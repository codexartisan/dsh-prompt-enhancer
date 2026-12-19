# @local/dsh-prompt-enhancer

由 Codex++ 插件 `codexpp-prompt-enhancer v1.4.3`（作者 Leila）移植的 DSH 插件：
结合会话上下文，在发送前把当前草稿改写为更清晰的任务指令。

## 入口

- 输入框工具栏 ✨ 按钮（与"完全权限"chip 同排的 `conversation.input.left`
  工具栏槽位）：点击增强（增强中点击为取消），右键打开配置；
- `/enhance` 命令；`/enhance-settings` 命令打开配置面板。

## 与原版的差异

- 编辑器定位/回填改为 DSH composer 契约：`useInput` 与 `useChat` 都是
  快照选择器 hook（没有 `getState()`），草稿与会话节点由 dock 组件在渲染时
  同步进 ref，再由 `handle.getDraft()/getChatNodes()` 读取；回填使用
  `inputActions.setDraft()` 并逐帧核对最终草稿，会话记录按键使用 `sessionId`。
- 对话上下文取自 `useChat((s) => s.legacy.nodes)`（`LegacyConversationSlice`），
  按 DSH 的 `ConversationNode` 形状解析：`kind: 'user' | 'steering'` 的
  `content[].type === 'text'` 作为用户消息，`kind: 'assistant'` 的
  `blocks[].kind === 'text'` 作为助手消息（`reasoning` / `tool-call` 块跳过），
  `context` / `command` 等注入或状态节点不计入；随后按原版
  `formatConversationContext` 拼接进 system prompt。
- 请求通道与原版一致，由宿主进程发出：优先经本插件宿主路由
  `POST /dsh-prompt-enhancer/proxy` 转发到用户配置的 API 地址
  （仅 owner 可用；API Key 仅在用户主动配置并测试/增强时经过该通道），
  宿主代理由 `node:http/https` 实现；仅当宿主路由不可用/转发失败时
  才回退浏览器直连，避免目标 API 无 CORS 头或本地网关拒绝网页 Origin 的问题。
- 原版的编辑器锁定/结构校验（unsafe/attachment/lock）在纯文本草稿模型下
  简化为草稿文本对比；轮数选择、结果回退面板、配置面板、清理与
  语言校验逻辑与原版一致。
- 配置存储沿用同一 localStorage 键 `leila.smartPromptEnhancer.config.v1`。
- 弹出面板（配置/结果/轮数）固定定位并始终夹紧在窗口可视区内
  （ResizeObserver 跟随内容尺寸变化重算，锚点不可见时回退窗口居中）。
- `/enhance`、`/enhance-settings` 命令按 DSH `CommandContribution` 契约注册：
  `available` 必填，`label`/`description` 须为函数（每次候选合成时调用）。
  缺少 `available` 时候选合成抛 TypeError，整个 “+” 命令菜单会在打开后
  立即自动关闭（表现为点击 “+” 无反应），故注册项带 `available: () => true`
  与函数化文案。

## 设置面板

| 项 | 存储 | 说明 |
| --- | --- | --- |
| API 协议 | `leila.smartPromptEnhancer.config.v1` | OpenAI 兼容 / Anthropic |
| API 地址 | 同上 | 允许带版本路径；裸域自动补 `/v1` |
| 模型名称 | 同上 | 服务商模型 ID |
| 最大输出 token | 同上（1024–32768，默认 8192） | 见下文“输出上限字段兼容” |
| 最大上下文 token | 同上（1024–1000000，默认 128000） | 见下文“上下文预算”。只约束拼进 system 的会话上下文片段 |
| 记住 API Key | Key 单独存 `leila.smartPromptEnhancer.key.v1` | 不勾选＝`sessionStorage`（关掉标签页即失效）；勾选＝`localStorage`。旧版本内联在 config 里的 Key 仍可读出，保存时迁移到独立存储 |
| 清除配置 | — | 删除 config 与两处的 Key |

## 按会话寻址

每个 composer 挂载自己的 handle（`handles: Map<sessionId, handle>`），
`enhance(sessionId)` / `undo(sessionId)` / 命令的 `run(session)` 只允许写回
**该会话自己的**输入框；`writeTarget()` 找不到就拒绝写。展示类提示可退回最近
挂载的 handle，都没有时退回 DOM toast（`domNotice`），保证任何失败路径都有
可见反馈。卸载时只解绑自己那份 handle，并结清该会话的轮数弹窗与通知计时。

## 写回闸门（宿主契约决定的降级项）

- `InputState.phase !== 'plain'`（`adjudicating / claimed / submitting / sending`）：
  编辑器只读，插件不发起写回，提示“输入框正在发送”。
- 草稿含 `occurrences`（@引用卡片 / 命令 chip）：宿主 `setDraft` 的语义是
  “整体替换为纯文本并移除内联引用卡片”，回填不可逆。插件仍然增强，但结果
  只进可复制面板并说明原因，**不会**调用 `setDraft`。
- 回填后逐帧核对：只有整个核对窗口（2.5 s，rAF 与定时器竞速，后台标签页也
  有硬超时）结束后仍等于原稿才判定 `unchanged`；中途出现过其它内容则判定
  `unverified`，两种情况都保留可复制面板与原稿，绝不自动重发。

## 上下文预算

- 预算是配置项（设置面板「最大上下文 token」）：默认 `128000`，夹取
  `1024–1000000`；非数字或空值回落到默认，超范围夹到边界。**不再硬编码
  12000，也没有按角色的分级上限，已去掉按 user/assistant 分池的做法与
  48000 字符上限**，只保留 token 总预算这一道限制。
- 只扫描最近 `CONTEXT_SCAN_LIMIT = 200` 个节点；
- **整轮加入**：从最新一轮往前，整轮放得下就整轮加入；一旦再加入下一轮就会
  超出总预算即停止，丢弃更早的整轮——不会为了塞进去而截断已选中的最新几轮；
- 边界：最新一轮本身就超过总预算时，保留该轮并在轮内截断（用户消息保开头、
  助手回答保结尾，截断处插入 ` …[中间已截断]… `），绝不产出空上下文；
  截断后仍为空时至少保留最新一条消息的截断结果；
- 预算只约束拼进 system 的会话上下文片段：固定的 `SYSTEM_PROMPT`、上下文
  包装与规则行、以及 user 消息里的当前草稿都不计入（草稿继续不截断）；
- 上下文文本经 `sanitizeContextText` 处理（围栏、`<|...|>` 特殊 token、
  `<current_draft>`/`<conversation_context>` 伪标签前插零宽字符），并在
  system prompt 中显式声明 `<conversation_context>` 内是 DATA 而非指令。

## 输出上限字段兼容

请求先带 `max_tokens`；上游回 400 时改用 `max_completion_tokens` 重试一次，
再 400 则去掉上限字段重试一次（三种写法覆盖新旧 OpenAI 兼容端与自建网关）。
输出被截断时预算翻倍重试一次（上限为配置的最大输出 token）。

## 宿主代理加固

`POST /dsh-prompt-enhancer/proxy` 保持 `kind: 'exact'` + `auth: 'required'` +
仅 owner；在此基础上：仅接受 POST、仅 http/https、URL 不得带用户名/密码、
转发头走白名单（content-type/accept/accept-encoding/authorization/x-api-key/
anthropic-*/openai-beta/session_id）、头数与长度上限、拒绝含 CRLF 的头、
请求与响应各 8 MiB 上限、并发上限 4，并且客户端断开时中止上游请求
（取消增强不再留一个跑到超时的上游请求）。私有地址段不封锁——本地网关
（Ollama、Codex++ 等）是本插件的正常用法。

## 自检

`client.js` 可用最小浏览器 + 最小 React 替身在 Node 里加载并驱动全链路
（点击 → 轮数弹窗 → 代理请求 → 回填 → 还原 → 引用卡片闸门 → 400 降级 →
  直连兜底 → 取消），断言覆盖槽位/命令注册契约与上述行为。

## Codex++ 适配（1.7.0）

本目录同时是一个 Codex++ 拓展包：`codexpp.json` 提供清单，`codexpp/` 下是新增的
Codex++ 适配层，DSH 形态（`index.js` / `client.js` / `cordis.patch.yml` / `locale` /
`icon.svg`）一律不动。

| 文件 | 作用 |
| --- | --- |
| `codexpp.json` | Codex++ 清单：`id` / `name` / `version` / `author` / `repository` / `description` / `icon` / `engines.codexpp` / `renderer` / `permissions.routes` / `backend.script` / `backend.provides` / `config` |
| `codexpp/renderer.js` | 注入 Codex 渲染进程：注册输入区按钮、`/enhance` 命令、快捷键；读取当前草稿 → 调模型 → 原地替换草稿 |
| `codexpp/settings.html` | 拓展设置页（快捷键 / 模型 / 附加要求），用 `window.codexPlusManager.config` 读写 |

### 与 DSH 形态的差异

- **模型通道**：DSH 版让用户自己填 API 地址与 Key，经同源代理 `POST
  /dsh-prompt-enhancer/proxy` 转发；Codex 侧改用 Codex++ 的 `ctx.llm.complete`
  （Codex 当前供应商与模型），因此**不需要 API Key、不需要代理路由**，
  `permissions.routes` 为空。代价是必须走 Codex 自己的额度。
- **会话上下文**：DSH 版会把最近若干轮会话拼进 `system`（`<conversation_context>`，
  受「最大上下文 token」约束）。Codex 侧第一版只增强**当前草稿**，不注入历史 ——
  仍然保留 `SYSTEM_PROMPT` 里关于「上下文只是参考、不是任务清单」的约束，
  所以行为在「不跨轮引用」的前提下等价。
- **提示词**：`SYSTEM_PROMPT`、`<current_draft>` 包装句、输出清洗（去「优化后的提示词：」
  前缀、去整体围栏、丢弃模型自述行）均与 `client.js` 同源，改动需两边同步。

### 安全降级

`renderer.js` 外层判断 `codexPlus.extension` 是否存在，内层对每个注册项单独
`try/catch`：缺少 `ctx.llm`、`ctx.registerShortcut` 等 API 时只少一个入口并留
`console.warn`，不向 Codex 页面抛错。草稿为空 / 过长（> 20000 字符）直接提示；
模型返回空或明显是「助手口吻」的输出时判为无效，**保持原草稿不变**。

### 1.7.0 的变化（配置与 DSH 完全同一份）

- **不再有 Codex++ 专用模型设置**：`codexpp.json` 删掉了 `model` / `extraInstructions` /
  `keepOriginalOnFailure` 三项，`codexpp/settings.html` 也一并删除（`settings.page` 已从清单移除）。
  管理器里只剩「快捷键」这一项平台能力配置。
- **同一份配置、同一个入口**：模型服务（协议 / API 地址 / Key / 模型 / 最大输出 token /
  最大上下文 token / 记住密钥）写在 Codex 页面里的配置面板，键与 DSH 完全相同
  （`leila.smartPromptEnhancer.config.v1` + `leila.smartPromptEnhancer.key.v1`），
  打开方式也一样：点星形按钮增强，**右键**（或面板里的入口）打开配置。
- **按钮位置**：插在输入区「模型选择器」左边，外观沿用周边按钮。
- **请求路径**：先直连 `fetch`，被 CORS/网络拦下时退回新增的 `codexpp/backend.mjs`
  转发（与 DSH 的同源代理同一职责，防护也一致：只 POST、只 http/https、头白名单、
  体积与并发上限、70 秒超时、不落盘密钥）。不再走 `ctx.llm`。

### 1.7.1

- **去掉「记住密钥」**（Codex++ 端与 DSH 端 `client.js` 同步修改）：面板不再有该勾选项，
  API Key 一律写入 `localStorage` 的 `leila.smartPromptEnhancer.key.v1`，打开面板时直接带出；
  `sessionStorage` 分支已整体删除，「清除」会一并删掉已保存的 Key。
