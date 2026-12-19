// @local/dsh-prompt-enhancer — host side.
// Ported from codexpp-prompt-enhancer v1.4.3. The original script talked to
// the user's model service through Codex++ bridge channels (script bridge /
// electron bridge). In DSH the client first tries a direct browser fetch and,
// when CORS or the network blocks it, falls back to this same-origin proxy
// route, which forwards the request with node:http/node:https.
//
// The route is exact-path, auth:'required' and owner-only, mirroring the
// dsh-screenshot host route. It only forwards requests the user explicitly
// triggers (test connection / enhance); no keys are stored host-side.
//
// Hardening on top of the owner-only gate:
// - only POST, only http/https, no credentials in the URL, header allowlist
//   (a browser page cannot turn this route into a generic header-smuggling
//   proxy for an arbitrary host);
// - bounded request/response bodies and a concurrency cap;
// - the upstream request is aborted when the client closes the connection
//   (取消增强不再留下一个跑到超时的上游请求).

import http from 'node:http';
import https from 'node:https';

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_HEADERS = 32;
const MAX_HEADER_VALUE_CHARS = 4096;
const MAX_CONCURRENT = 4; // 同一时刻最多转发 4 个上游请求
const PROXY_TIMEOUT_MS = 70_000; // client aborts at 60s; leave margin

// 只透传模型 API 真正需要的头。其余（Cookie、Referer、X-Forwarded-* 等）
// 一律不转发，避免这条同源路由被当作任意主机的通用代理使用。
const ALLOWED_REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'accept-encoding',
  'authorization',
  'x-api-key',
  'anthropic-version',
  'anthropic-beta',
  'openai-beta',
  'session_id',
]);

let inFlight = 0;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

function readBoundedBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('请求体超过大小限制'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 转发目标校验：协议、主机名、URL 内不得携带凭据。
// 本地网关（127.0.0.1 / localhost / 局域网 Ollama）是本插件的正常用法，
// 因此这里不封锁私有地址段，只封锁“任意 URL 都能带任意头转发”的滥用面。
function validateTarget(urlString) {
  let target;
  try {
    target = new URL(String(urlString || ''));
  } catch {
    throw Object.assign(new Error('无效的 API 地址'), { statusCode: 400 });
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:')
    throw Object.assign(new Error('仅支持 http/https API 地址'), { statusCode: 400 });
  if (!target.hostname)
    throw Object.assign(new Error('API 地址缺少主机名'), { statusCode: 400 });
  if (target.username || target.password)
    throw Object.assign(new Error('API 地址不能包含用户名或密码'), { statusCode: 400 });
  return target;
}

function buildForwardHeaders(headers) {
  const out = {};
  let count = 0;
  for (const [name, value] of Object.entries(headers || {})) {
    const key = String(name || '').toLowerCase();
    if (!ALLOWED_REQUEST_HEADERS.has(key)) continue;
    const text = String(value ?? '');
    if (!key || !text || text.length > MAX_HEADER_VALUE_CHARS) continue;
    if (count >= MAX_REQUEST_HEADERS) break;
    // 头名/值里不允许出现 CRLF，避免请求走私。
    if (/[\r\n]/.test(key) || /[\r\n]/.test(text)) continue;
    out[key] = text;
    count += 1;
  }
  if (!out['content-type']) out['content-type'] = 'application/json';
  // 显式要求不压缩：转发层直接把上游字节当 UTF-8 交给客户端解析，
  // 避免上游返回 gzip 时被当成 JSON 文本导致解析失败。
  if (!out['accept-encoding']) out['accept-encoding'] = 'identity';
  return out;
}

function forward(urlString, method, headers, body, signal) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = validateTarget(urlString);
    } catch (error) {
      reject(error);
      return;
    }
    if (signal?.aborted) {
      reject(Object.assign(new Error('请求已取消'), { statusCode: 499 }));
      return;
    }
    const isHttps = target.protocol === 'https:';
    const mod = isHttps ? https : http;
    const outHeaders = buildForwardHeaders(headers);
    const payload = Buffer.from(String(body ?? ''), 'utf8');
    if (payload.length > MAX_BODY_BYTES) {
      reject(Object.assign(new Error('请求体超过大小限制'), { statusCode: 413 }));
      return;
    }
    outHeaders['content-length'] = String(payload.length);
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method: method || 'POST',
        headers: outHeaders,
        signal,
      },
      (upstream) => {
        const chunks = [];
        let size = 0;
        upstream.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            upstream.destroy();
            reject(Object.assign(new Error('上游响应过大'), { statusCode: 502 }));
            return;
          }
          chunks.push(chunk);
        });
        upstream.on('end', () => {
          resolve({ status: upstream.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        upstream.on('error', (error) => {
          reject(Object.assign(error, error?.statusCode ? {} : { statusCode: 502 }));
        });
      },
    );
    req.setTimeout(PROXY_TIMEOUT_MS, () => {
      req.destroy(Object.assign(new Error('上游请求超时'), { statusCode: 504 }));
    });
    req.on('error', (error) => {
      // 保留自身携带的状态码（如超时 504），避免被覆盖成 502。
      reject(Object.assign(error, error?.statusCode ? {} : { statusCode: 502 }));
    });
    req.end(payload);
  });
}

export const inject = ['webServer'];

export function apply(ctx) {
  ctx.effect(() => {
    const d1 = ctx.webServer.register(
      {
        kind: 'exact',
        auth: 'required',
        path: '/dsh-prompt-enhancer/proxy',
        handler: async (req, res, peer) => {
          const abort = new AbortController();
          let reserved = false;
          // 客户端断开（取消增强 / 页面卸载）时中止上游请求：原本上游会
          // 一路跑到 70 秒超时，白烧额度并占用并发。
          res.on('close', () => abort.abort());
          try {
            if (peer?.principal?.kind !== 'owner') {
              sendJson(res, 403, { ok: false, error: '无权使用该代理' });
              return;
            }
            if (req.method !== 'POST') {
              sendJson(res, 400, { ok: false, error: '代理仅支持 POST 请求' });
              return;
            }
            if (inFlight >= MAX_CONCURRENT) {
              sendJson(res, 429, { ok: false, error: '代理并发已满，请稍后重试' });
              return;
            }
            // 名额在读体之前占用：否则同一瞬间到达的一批请求都看到“还有名额”，
            // 并发上限形同虚设。
            inFlight += 1;
            reserved = true;
            const contentType = String(req.headers['content-type'] || '');
            if (!/application\/json/i.test(contentType)) {
              sendJson(res, 415, { ok: false, error: '仅支持 application/json 请求体' });
              return;
            }
            const raw = await readBoundedBody(req, MAX_BODY_BYTES);
            let payload;
            try {
              payload = JSON.parse(raw || '{}');
            } catch {
              sendJson(res, 400, { ok: false, error: '请求体不是有效 JSON' });
              return;
            }
            const target = String(payload?.url || '');
            // 具体协议/凭据判定交给 validateTarget，给出可诊断的中文原因，
            // 这里只挡空值，避免把“协议不对”误报成“地址无效”。
            if (!target.trim()) {
              sendJson(res, 400, { ok: false, error: '缺少 API 地址' });
              return;
            }
            const method = String(payload?.method || 'POST').toUpperCase();
            if (method !== 'POST') {
              sendJson(res, 400, { ok: false, error: '代理仅支持 POST 请求' });
              return;
            }
            let result;
            try {
              result = await forward(
                target,
                method,
                payload?.headers || {},
                payload?.body ?? '',
                abort.signal,
              );
            } catch (error) {
              const status = error?.statusCode || 502;
              const code = status >= 400 && status < 600 ? status : 502;
              sendJson(res, code, {
                ok: false,
                error: String(error?.message || error || '代理请求失败'),
              });
              return;
            }
            sendJson(res, 200, { ok: true, status: result.status, body: result.body });
          } catch (error) {
            try {
              sendJson(
                res,
                error?.statusCode || 500,
                { ok: false, error: String(error?.message || error || '代理请求失败') },
              );
            } catch {
              /* 响应已关闭 */
            }
          } finally {
            if (reserved) inFlight -= 1;
            abort.abort();
          }
        },
      },
    );
    return () => {
      d1?.();
    };
  }, 'dsh-prompt-enhancer web routes');
}
