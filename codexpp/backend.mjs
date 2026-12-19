// Codex++ 常驻后台（dsh-prompt-enhancer）。
//
// 页面直接 fetch 用户配置的模型服务时，常被 CORS 拦下（DSH 端也遇到过，
// 那边用同源路由 `/dsh-prompt-enhancer/proxy` 兜底）。Codex++ 没有那条路由，
// 于是由这里承担同样职责：把页面发来的请求用 node:http/https 转发出去。
//
// 与 DSH 版 index.js 的防护一致：
// - 只 POST、只 http/https、URL 里不许带凭据；
// - 请求头白名单，不透传 Cookie / Referer 等；
// - 请求与响应都有体积上限、并发上限与超时。
//
// 这里不存任何密钥：Key 只随页面请求头过来，用完即弃。
//
// 另外提供参考项目（codexpp-prompt-enhancer v1.4.3）同款的原始上下文服务
// `codex.rawContext.read`：用 sqlite3 查 ~/.codex/state_5.sqlite 的
// threads.rollout_path，再解析 ~/.codex/sessions/（含 archived_sessions/）下的
// rollout JSONL，抽出 user/assistant 消息。sqlite3 找不到时 read 返回
// { ok:false, error }，页面侧自动退回 sessionQuery 路径。

import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_VALUE_CHARS = 4096;
const MAX_CONCURRENT = 4;
const PROXY_TIMEOUT_MS = 70_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RAW_CONTEXT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_MESSAGES = 8;

const ALLOWED_REQUEST_HEADERS = new Set([
  "content-type",
  "accept",
  "accept-encoding",
  "authorization",
  "x-api-key",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
]);

let inFlight = 0;

function validateTarget(urlString) {
  let target;
  try {
    target = new URL(String(urlString || ""));
  } catch {
    throw new Error("无效的 API 地址");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("仅支持 http/https API 地址");
  if (!target.hostname) throw new Error("API 地址缺少主机名");
  if (target.username || target.password) throw new Error("API 地址不能包含用户名或密码");
  return target;
}

function buildForwardHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const key = String(name || "").toLowerCase();
    if (!ALLOWED_REQUEST_HEADERS.has(key)) continue;
    const text = String(value ?? "");
    if (!key || !text || text.length > MAX_HEADER_VALUE_CHARS) continue;
    if (/[\r\n]/.test(key) || /[\r\n]/.test(text)) continue;
    out[key] = text;
  }
  if (!out["content-type"]) out["content-type"] = "application/json";
  if (!out["accept-encoding"]) out["accept-encoding"] = "identity";
  return out;
}

function forward(urlString, headers, body) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = validateTarget(urlString);
    } catch (error) {
      reject(error);
      return;
    }
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const outHeaders = buildForwardHeaders(headers);
    const payload = Buffer.from(String(body ?? ""), "utf8");
    if (payload.length > MAX_BODY_BYTES) {
      reject(new Error("请求体超过大小限制"));
      return;
    }
    outHeaders["content-length"] = String(payload.length);
    const request = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method: "POST",
        headers: outHeaders,
      },
      (upstream) => {
        const chunks = [];
        let size = 0;
        upstream.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            upstream.destroy();
            reject(new Error("上游响应过大"));
            return;
          }
          chunks.push(chunk);
        });
        upstream.on("end", () => {
          resolve({ status: upstream.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") });
        });
        upstream.on("error", (error) => reject(error));
      },
    );
    request.setTimeout(PROXY_TIMEOUT_MS, () => request.destroy(new Error("上游请求超时")));
    request.on("error", (error) => reject(error));
    request.end(payload);
  });
}

// ---- 原始上下文（照参考项目 backend/main.mjs 移植）----

const codexHome = () =>
  process.env.CODEX_HOME ||
  path.join(process.env.USERPROFILE || os.homedir(), ".codex");

const normalizePath = (value) => {
  let result = String(value || "").trim();
  if (result.startsWith("\\\\?\\UNC\\")) result = `\\\\${result.slice(8)}`;
  else if (result.startsWith("\\\\?\\")) result = result.slice(4);
  return result;
};

const sqlQuote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let sqlitePromise = null;
function findSqlite() {
  sqlitePromise ??= (async () => {
    const candidates = [
      process.env.SQLITE3_PATH,
      "sqlite3",
      path.join(process.env.LOCALAPPDATA || "", "Android", "Sdk", "platform-tools", "sqlite3.exe"),
      path.join(process.env.CONDA_PREFIX || "", "Library", "bin", "sqlite3.exe"),
      path.join(os.homedir(), "miniconda3", "Library", "bin", "sqlite3.exe"),
      "C:\\Softwares\\miniconda\\Library\\bin\\sqlite3.exe",
    ].filter(Boolean);
    const errors = [];
    for (const candidate of candidates) {
      try {
        const result = await runProcess(candidate, ["-version"], { timeout: 3000 });
        if (result.code === 0) return candidate;
        errors.push(result.stderr.trim() || `${candidate} exited ${result.code}`);
      } catch (error) {
        errors.push(String(error?.message || error));
      }
    }
    throw new Error(`找不到 sqlite3：${errors[0] || "unknown"}`);
  })();
  return sqlitePromise;
}

function runProcess(command, args, { timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`${command} timed out`));
    }, timeout);
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function sqliteJson(dbPath, sql) {
  const sqlite = await findSqlite();
  const result = await runProcess(sqlite, [
    "-json",
    "-cmd",
    ".timeout 5000",
    dbPath,
    sql,
  ]);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `sqlite3 exited ${result.code}`);
  const text = result.stdout.trim();
  if (!text) return [];
  try {
    return JSON.parse(text);
  } catch {
    // sqlite3 -json 每行一个对象；解析失败时按行拼数组。
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  }
}

async function collectRolloutFiles(fs, directory, pattern, found, depth = 0) {
  if (depth > 3 || !existsSync(directory)) return;
  const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectRolloutFiles(fs, full, pattern, found, depth + 1);
    } else if (pattern.test(entry.name)) {
      found.add(full);
    }
  }
}

async function listRolloutPaths(threadId) {
  const home = codexHome();
  const stateDb = path.join(home, "state_5.sqlite");
  const rows = await sqliteJson(
    stateDb,
    `SELECT rollout_path FROM threads WHERE id = ${sqlQuote(threadId)} LIMIT 1;`,
  );
  const primary = normalizePath(rows?.[0]?.rollout_path);
  const fs = await import("node:fs");
  const pattern = new RegExp(
    `^rollout-.+-${escapeRegExp(threadId)}(?:_[0-9a-z-]+)?\\.jsonl$`,
    "i",
  );
  const found = new Set();
  if (primary) found.add(primary);
  for (const directory of [path.join(home, "sessions"), path.join(home, "archived_sessions")]) {
    await collectRolloutFiles(fs, directory, pattern, found);
  }
  const existing = [...found]
    .filter((candidate) => existsSync(candidate))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b), "en"));
  if (!existing.length) throw new Error("没有找到该会话的 rollout 文件");
  const resolvedPrimary = primary
    ? existing.find((candidate) => path.resolve(candidate).toLowerCase() === path.resolve(primary).toLowerCase())
    : null;
  return { stateDb, rolloutPaths: existing, rolloutPath: resolvedPrimary || existing.at(-1) };
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (typeof item === "string") return item;
      if (!item || typeof item !== "object") return "";
      if (typeof item.text === "string") return item.text;
      if (typeof item.content === "string") return item.content;
      if (typeof item.output === "string") return item.output;
      if (item.type === "input_image" || item.type === "output_image" || item.type === "image") {
        return "[图片]";
      }
      return "";
    })
    .join("\n")
    .trim();
}

function messageFromRecord(record, includeDeveloper, includeHarness) {
  if (!record || typeof record !== "object") return null;
  const payload = record.payload;
  if (!payload || typeof payload !== "object") return null;
  let role = "";
  let content = null;
  let source = "";
  let provenance = "";

  if (record.type === "response_item" && payload.type === "message") {
    role = String(payload.role || "");
    content = payload.content;
    source = "response_item";
    provenance = String(
      payload.internal_chat_message_metadata_passthrough?.content_item_metadata?.[0]?.provenance?.type
      || "",
    );
  } else if (record.type === "event_msg" && payload.type === "item_completed") {
    const item = payload.item;
    if (!item) return null;
    const itemType = String(item.type || "").toLowerCase();
    if (itemType === "usermessage") {
      role = "user";
      provenance = "user";
    } else if (itemType === "agentmessage") {
      role = "assistant";
      provenance = "assistant";
    } else if (itemType === "message") role = String(item.role || "");
    else return null;
    content = item.content;
    source = "event_msg.item_completed";
  } else {
    return null;
  }

  if (role !== "user" && role !== "assistant" && !(includeDeveloper && role === "developer")) return null;
  if (role === "user" && provenance === "harness" && !includeHarness) return null;
  const text = contentText(content);
  if (!text) return null;
  return {
    role,
    text,
    ordinal: Number.isFinite(record.ordinal) ? record.ordinal : null,
    timestamp: typeof record.timestamp === "string" ? record.timestamp : "",
    source,
    provenance,
  };
}

function comparableText(value) {
  return String(value || "")
    .replace(/<image\b[^>]*>/gi, "")
    .replace(/\[图片\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function dedupe(messages) {
  const output = [];
  const seen = new Set();
  for (const message of messages) {
    const key = `${message.role}|${comparableText(message.text)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(message);
  }
  return output;
}

async function readRawContext(input = {}) {
  const threadId = String(input.sessionId || input.threadId || "").trim().replace(/^local:/, "");
  if (!UUID.test(threadId)) throw new Error("会话 ID 无效");
  const maxMessages = Math.max(1, Math.min(50, Math.trunc(Number(input.maxMessages) || DEFAULT_MAX_MESSAGES)));
  const includeDeveloper = input.includeDeveloper === true;
  const includeHarness = input.includeHarness === true;
  const { stateDb, rolloutPaths, rolloutPath } = await listRolloutPaths(threadId);

  const fs = await import("node:fs");
  const readline = await import("node:readline");
  const all = [];
  let lineCount = 0;
  for (const filePath of rolloutPaths) {
    for await (const line of readline.createInterface({
      input: fs.createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    })) {
      lineCount += 1;
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const message = messageFromRecord(record, includeDeveloper, includeHarness);
      if (message) all.push(message);
    }
  }

  const deduped = dedupe(all);
  const messages = deduped.slice(-maxMessages);
  return {
    ok: true,
    strategy: "raw-rollout",
    sessionId: threadId,
    codexHome: codexHome(),
    stateDb,
    sourcePath: rolloutPath,
    sourcePaths: rolloutPaths,
    lineCount,
    messageCount: deduped.length,
    rawMessageCount: all.length,
    messages,
  };
}

// Codex++ 约定：默认导出接收 ({ config, provide }) 的工厂，用 provide("名字", 值)
// 注册后台服务（清单 backend.provides 里声明的名字必须在这里 provide 出来）。
export default ({ config, provide } = {}) => {
  const service = {
    async proxy(params) {
      if (inFlight >= MAX_CONCURRENT) return { error: "转发并发已满，请稍后重试" };
      inFlight += 1;
      try {
        const result = await forward(params?.url, params?.headers, params?.body);
        return result;
      } catch (error) {
        return { error: String(error?.message || error || "转发失败") };
      } finally {
        inFlight -= 1;
      }
    },

    // 与参考项目 codex.rawContext.read 同一签名：{ sessionId, maxMessages }。
    // 失败不抛：返回 { ok:false, error }，页面侧据此退回 sessionQuery。
    async read(params) {
      if (config?.rawContextEnabled === false) {
        return { ok: false, error: "原始上下文服务已在拓展设置中停用" };
      }
      try {
        return await readRawContext(params || {});
      } catch (error) {
        return { ok: false, error: String(error?.message || error || "读取失败") };
      }
    },
  };
  // 后台服务经桥接代理给页面：页面调 ctx.get("codex.rawContext").read(...) 时，
  // 任意方法名都会转发到这里导出的同名方法。
  if (typeof provide === "function") {
    provide("codex.rawContext", service);
  }
  return service;
};
