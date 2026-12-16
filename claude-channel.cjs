"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const config = require("./lib/config.cjs");
const { insideAny } = require("./lib/paths.cjs");
const exec = require("./lib/exec.cjs");

// 路由里本机 Claude 通道的所有路径、命令和权限都来自配置（router 段）。
const cfg = config.current();
const routerCfg = cfg.router;
const CLAUDE_BIN = routerCfg.claude.command;
const LEAD_PROTOCOL_PATH = routerCfg.lead_protocol;
const DEFAULT_SESSION_FILE = routerCfg.session_file;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BUSY_MESSAGE = "这个会话的 Claude 还在处理上一条消息，请稍后再发";
const KEEPALIVE_MS = 15000;

let spawnImpl = (...args) => defaultSpawn(...args);
const running = new Set();

// 把消息内容转成纯文本。
function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && (block.type === "text" || block.type === "input_text") && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return parts.join("\n");
  }
  if (content == null) return "";
  return String(content);
}

// 提取请求的首条 system 文本。
function extractSystemText(body) {
  if (!body) return "";
  if (body.system != null) return contentToText(body.system);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (message && (message.role === "system" || message.role === "developer")) {
      const text = contentToText(message.content);
      if (text !== "") return text;
    }
  }
  return "";
}

// 归一化请求中的对话记录。
function extractConversation(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  const entries = [];
  for (const message of messages) {
    if (!message) continue;
    const role = message.role;
    if (role === "system" || role === "developer") continue;
    if (role === "assistant") {
      const text = contentToText(message.content);
      if (text.trim() !== "") entries.push({ kind: "assistant", text });
      continue;
    }
    if (role === "tool" || role === "function") {
      entries.push({ kind: "tool", text: contentToText(message.content).slice(0, 2000) });
      continue;
    }
    if (role === "user") {
      const text = contentToText(message.content);
      if (text.trim() !== "") entries.push({ kind: "user", text });
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block && block.type === "tool_result") {
            entries.push({ kind: "tool", text: contentToText(block.content).slice(0, 2000) });
          }
        }
      }
    }
  }
  let firstUser = "";
  let latestUser = "";
  let latestUserIndex = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].kind === "user") {
      if (firstUser === "") firstUser = entries[i].text;
      latestUser = entries[i].text;
      latestUserIndex = i;
    }
  }
  const history = latestUserIndex >= 0 ? entries.slice(0, latestUserIndex) : entries.slice();
  return { entries, history, firstUser, latestUser };
}

// 计算会话指纹。
function computeFingerprint(model, systemText, userText) {
  const hash = crypto.createHash("sha1");
  hash.update(String(model || "") + String(systemText || "").slice(0, 2000) + String(userText || "").slice(0, 2000), "utf8");
  return hash.digest("hex");
}

// 提取客户端提供的会话标识（按固定优先级）。
function extractClientSessionId(req, body) {
  const headers = req && req.headers && typeof req.headers === "object" ? req.headers : {};
  const pickHeader = (name) => {
    let value = headers[name];
    if (value === undefined) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === name) {
          value = headers[key];
          break;
        }
      }
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item != null && String(item).trim() !== "") return String(item).trim();
      }
      return "";
    }
    return value != null && String(value).trim() !== "" ? String(value).trim() : "";
  };
  for (const name of ["x-session-id", "session_id", "x-conversation-id"]) {
    const value = pickHeader(name);
    if (value !== "") return value;
  }
  const b = body || {};
  const metadata = b.metadata && typeof b.metadata === "object" ? b.metadata : {};
  const candidates = [b.session_id, b.conversation_id, metadata.session_id, metadata.user_id];
  for (const candidate of candidates) {
    if (candidate != null && String(candidate).trim() !== "") return String(candidate).trim();
  }
  return "";
}

// 计算除最后一条 user 消息之外全部消息的哈希指纹。
function computeHistoryFingerprint(model, body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  let lastUserIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i] && messages[i].role === "user") lastUserIndex = i;
  }
  const kept = [];
  for (let i = 0; i < messages.length; i++) {
    if (i !== lastUserIndex) kept.push(messages[i]);
  }
  return hashMessages(model, kept);
}

// 历史哈希只看角色和纯文本：客户端回传助手消息时常多带字段或换成数组格式，不归一化就永远对不上。
function hashMessages(model, list) {
  const normalized = (list || []).map((m) => [String((m && m.role) || ""), contentToText(m && m.content).trim()]);
  return crypto.createHash("sha1").update(String(model || "") + "\u0000" + JSON.stringify(normalized), "utf8").digest("hex");
}

// 根据客户端会话标识或历史前缀计算指纹。
function fingerprintForRequest(model, body, req) {
  const clientSessionId = extractClientSessionId(req, body);
  if (clientSessionId !== "") {
    return crypto.createHash("sha1").update(String(model || "") + "\u0000client\u0000" + clientSessionId, "utf8").digest("hex");
  }
  return computeHistoryFingerprint(model, body);
}

// 判断会话映射项是否过期。
function isExpiredSession(entry, now) {
  if (!entry || !entry.session_id) return true;
  const updated = typeof entry.updated_at === "number" ? entry.updated_at : Date.parse(entry.updated_at);
  if (!Number.isFinite(updated)) return true;
  return now - updated > SESSION_TTL_MS;
}

// 读取会话映射并清理超过 7 天的项。
function loadSessions(file, now = Date.now()) {
  const target = file || DEFAULT_SESSION_FILE;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    raw = {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = {};
  const kept = {};
  let removed = false;
  for (const [key, entry] of Object.entries(raw)) {
    if (isExpiredSession(entry, now)) {
      removed = true;
      continue;
    }
    kept[key] = entry;
  }
  if (removed) {
    try {
      writeSessions(target, kept);
    } catch {
      // 忽略清理写回失败。
    }
  }
  return kept;
}

// 用临时文件加改名原子写入会话映射。
function writeSessions(file, sessions) {
  const target = file || DEFAULT_SESSION_FILE;
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = target + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(sessions || {}, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

// 合并并保存单个会话映射项。
function updateSessionEntry(file, fingerprint, sessionId, now = Date.now(), messageCount = null) {
  const target = file || DEFAULT_SESSION_FILE;
  const sessions = loadSessions(target, now);
  const entry = { session_id: sessionId, updated_at: new Date(now).toISOString() };
  if (typeof messageCount === "number" && Number.isFinite(messageCount)) {
    entry.message_count = messageCount;
  }
  sessions[fingerprint] = entry;
  writeSessions(target, sessions);
  return sessions;
}

// MCP 配置：显式配置了就用；否则在 runtime_root 下生成一份指向本包 bridge.cjs 的配置。
function mcpConfigPath() {
  if (routerCfg.mcp_config) return routerCfg.mcp_config;
  const target = path.join(cfg.paths.runtime_root, "mcp.generated.json");
  const value = {
    mcpServers: {
      "agent-team": {
        command: process.execPath,
        args: [path.join(cfg.paths.team_root, "bridge.cjs")],
        env: { AGENT_TEAM_CONFIG: cfg.file }
      }
    }
  };
  const text = JSON.stringify(value, null, 2) + "\n";
  let current = null;
  try { current = fs.readFileSync(target, "utf8"); } catch {}
  if (current !== text) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
  }
  return target;
}

// 从 system 文本解析位于 workspace_roots 之内且存在的第一个工作目录（支持 Windows 盘符路径和 POSIX 绝对路径）。
function resolveWorkdir(systemText) {
  const roots = cfg.workspace_roots;
  const text = String(systemText || "");
  const pattern = /[A-Za-z]:[\\/][^\s"'<>|*?]+|(?<![\w.~:])\/[^\s"'<>|*?]+/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0].split(/[，。；：！？、）】》]/)[0].replace(/[.,;:!?，。；：！？、)）\]】》`]+$/u, "");
    if (!raw) continue;
    const candidate = path.resolve(raw);
    if (!insideAny(candidate, roots)) continue;
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
    } catch {
      continue;
    }
    return candidate;
  }
  return roots[0];
}

// 把 tool_use 块转成一行进度文字。
function formatToolProgress(block) {
  const name = block && block.name ? String(block.name) : "tool";
  const rawInput = block ? block.input : undefined;
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  if (name.includes("team_dispatch")) {
    let target = input.model;
    if (target == null || target === "") {
      if (Array.isArray(input.models)) target = input.models.join(",");
      else if (input.models != null) target = String(input.models);
    }
    if (target == null || target === "") target = input.role != null ? String(input.role) : "";
    const goal = String(input.goal == null ? "" : input.goal).slice(0, 40);
    return "\n> [派活] " + target + "：" + goal + "\n";
  }
  let summary = "";
  try {
    summary = rawInput == null ? "" : typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
  } catch {
    summary = String(rawInput);
  }
  if (summary == null) summary = "";
  summary = summary.replace(/\s+/g, " ").trim();
  summary = Array.from(summary).slice(0, 60).join("");
  return "\n> [工具] " + name + (summary ? " " + summary : "") + "\n";
}

// 组装 Claude CLI 的命令行参数。默认只给只读工具和 agent-team MCP；编辑/命令权限要在 router.claude 里显式配置。
function buildClaudeArgs(opts, options = {}) {
  const settings = routerCfg.claude;
  const args = [
    ...settings.args_prefix,
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    opts.model,
    "--setting-sources",
    settings.setting_sources,
    "--permission-mode",
    settings.permission_mode,
    "--allowedTools",
    settings.allowed_tools,
    "--mcp-config",
    options.mcpConfig || mcpConfigPath(),
  ];
  if (opts.lead) {
    // 协议是多行文本；经 .cmd 包装启动时 Windows 会在换行处截断参数，所以只传文件路径。
    args.push("--append-system-prompt-file", options.leadFile || LEAD_PROTOCOL_PATH);
  }
  if (options.sessionId) args.push("--resume", options.sessionId);
  return args;
}

// 构造子进程环境变量，剔除嵌套 Claude/Codex 标记。
function buildChildEnv(baseEnv = process.env) {
  return exec.childEnv(baseEnv);
}

// 构造无会话映射时通过 stdin 传入的提示词。
function buildFreshPrompt(conversation) {
  const lines = ["以下是之前的对话记录："];
  for (const entry of conversation.history.slice(-20)) {
    const label = entry.kind === "user" ? "用户" : entry.kind === "assistant" ? "助手" : "工具结果";
    const text = entry.kind === "tool" ? entry.text.slice(0, 2000) : entry.text;
    lines.push(label + "：" + text);
  }
  lines.push("现在的新消息：" + conversation.latestUser);
  return lines.join("\n");
}

// 解析本次请求的总超时毫秒数，可用环境变量覆盖。
function resolveTimeoutMs(isStream) {
  const raw = process.env.ELL_CLAUDE_TIMEOUT_MS;
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return isStream ? 30 * 60 * 1000 : 10 * 60 * 1000;
}

// 抹掉文本中的常见密钥样式。
function scrubSecrets(text) {
  let out = String(text == null ? "" : text);
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "***");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{8,}=*/gi, "Bearer ***");
  out = out.replace(/\b(token|password|passwd|pwd|secret|api[_-]?key)(["']?\s*[:=]\s*['"]?)([^\s'",;]+)/gi, function (match, key, sep) {
    return key + sep + "***";
  });
  return out;
}

// 构造 JSON 错误响应体。
function errorPayload(protocol, message, type) {
  if (protocol === "anthropic") {
    return { type: "error", error: { type: type || "api_error", message } };
  }
  return { error: { message, type: type || "api_error" } };
}

// 写出 JSON 响应。
function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

// 结束子进程树（异步，不阻塞响应）。
function killProcessTree(pid) {
  exec.killProcessTree(pid, false);
}

// 默认 spawn：先把 .cmd/.bat 等命令解析成可直接启动的形式。
function defaultSpawn(command, args, options) {
  const resolved = exec.resolveSpawn(command, args);
  return childProcess.spawn(resolved.file, resolved.args, Object.assign({}, options, resolved.options));
}

// 处理一次本地 Claude 请求并写完整 HTTP 响应。
async function runClaude(opts, req, res) {
  const options = opts || {};
  const protocol = options.protocol === "anthropic" ? "anthropic" : "openai";
  const body = options.body && typeof options.body === "object" && !Array.isArray(options.body) ? options.body : {};
  const sessionFile = options.sessionFile || DEFAULT_SESSION_FILE;
  const systemText = extractSystemText(body);
  const conversation = extractConversation(body);
  const messagesLength = Array.isArray(body.messages) ? body.messages.length : 0;
  const fingerprint = fingerprintForRequest(options.model, body, req);
  if (running.has(fingerprint)) {
    sendJson(res, 429, errorPayload(protocol, BUSY_MESSAGE, "rate_limit_error"));
    return;
  }
  running.add(fingerprint);
  let released = false;
  // 释放同指纹并发锁。
  const release = () => {
    if (released) return;
    released = true;
    running.delete(fingerprint);
  };
  const isStream = Boolean(options.stream);
  const responseId = protocol === "anthropic"
    ? "msg_" + crypto.randomBytes(12).toString("hex")
    : "chatcmpl-" + crypto.randomBytes(12).toString("hex");
  const createdAt = Math.floor(Date.now() / 1000);
  let child = null;
  let finished = false;
  let aborted = false;
  let started = false;
  let openaiContentSent = false;
  let fullText = "";
  let stderrText = "";
  let sessionId = "";
  let lineBuffer = "";
  let keepaliveTimer = null;
  let timeoutTimer = null;
  let resolveDone = null;
  // 结束本次请求的等待。
  const settle = () => {
    if (!resolveDone) return;
    const fn = resolveDone;
    resolveDone = null;
    fn();
  };
  // 清理保活定时器。
  const clearKeepalive = () => {
    if (!keepaliveTimer) return;
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  };
  // 清理总超时定时器。
  const clearTimeoutTimer = () => {
    if (!timeoutTimer) return;
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
  };
  // 写出一个 SSE 事件。
  const writeEvent = (name, payload) => {
    res.write("event: " + name + "\ndata: " + JSON.stringify(payload) + "\n\n");
  };
  // 开始流式响应并写出协议起始事件。
  const startStream = () => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "connection": "keep-alive",
      "x-accel-buffering": "no",
    });
    if (protocol === "anthropic") {
      writeEvent("message_start", {
        type: "message_start",
        message: {
          id: responseId,
          type: "message",
          role: "assistant",
          model: options.publicModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      writeEvent("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
    }
  };
  // 输出一段文字或进度文字。
  const emitText = (text) => {
    if (text == null) return;
    const piece = String(text);
    if (piece === "") return;
    fullText += piece;
    if (!isStream || aborted) return;
    startStream();
    if (protocol === "anthropic") {
      writeEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: piece },
      });
      return;
    }
    const delta = openaiContentSent ? { content: piece } : { role: "assistant", content: piece };
    openaiContentSent = true;
    const chunk = {
      id: responseId,
      object: "chat.completion.chunk",
      created: createdAt,
      model: options.publicModel,
      choices: [{ index: 0, delta, finish_reason: null }],
    };
    res.write("data: " + JSON.stringify(chunk) + "\n\n");
  };
  // 正常结束流式响应。
  const finishStream = () => {
    if (finished || aborted) return;
    startStream();
    if (protocol === "anthropic") {
      writeEvent("content_block_stop", { type: "content_block_stop", index: 0 });
      writeEvent("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 0 },
      });
      writeEvent("message_stop", { type: "message_stop" });
    } else {
      if (!openaiContentSent) {
        const firstChunk = {
          id: responseId,
          object: "chat.completion.chunk",
          created: createdAt,
          model: options.publicModel,
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        };
        res.write("data: " + JSON.stringify(firstChunk) + "\n\n");
        openaiContentSent = true;
      }
      const stopChunk = {
        id: responseId,
        object: "chat.completion.chunk",
        created: createdAt,
        model: options.publicModel,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      };
      res.write("data: " + JSON.stringify(stopChunk) + "\n\n");
      res.write("data: [DONE]\n\n");
    }
    finished = true;
    clearKeepalive();
    res.end();
  };
  // 输出非流式完整响应。
  const sendFinal = () => {
    if (finished || aborted) return;
    finished = true;
    clearKeepalive();
    if (protocol === "anthropic") {
      const message = {
        id: responseId,
        type: "message",
        role: "assistant",
        model: options.publicModel,
        content: [{ type: "text", text: fullText }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      };
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(message));
      return;
    }
    const completion = {
      id: responseId,
      object: "chat.completion",
      created: createdAt,
      model: options.publicModel,
      choices: [{ index: 0, message: { role: "assistant", content: fullText }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(completion));
  };
  // 处理子进程失败并返回错误状态码或流内错误文字。
  const failResponse = (message, status = 502) => {
    if (finished || aborted) return;
    const trimmed = scrubSecrets(stderrText.trim());
    const detail = scrubSecrets(trimmed ? message + "：" + trimmed.slice(-500) : message);
    if (!isStream || !started) {
      finished = true;
      clearKeepalive();
      sendJson(res, status, errorPayload(protocol, detail, "api_error"));
      return;
    }
    emitText("\n> [错误] " + detail + "\n");
    finishStream();
  };
  // 写回会话映射。
  const recordSession = (id) => {
    if (!id) return;
    try {
      updateSessionEntry(sessionFile, fingerprint, id, Date.now(), messagesLength);
      // 客户端没给会话标识时（不少 OpenAI 兼容客户端都不给），下一轮的指纹 = 本轮全部消息 + 本轮回答。
      // 提前按它登记一份，下一轮才能续接同一个 Claude 会话，不然每轮都冷启动、多花几倍钱。
      if (extractClientSessionId(req, body) === "" && fullText) {
        const priorMessages = Array.isArray(body && body.messages) ? body.messages : [];
        const nextFingerprint = hashMessages(options.model, priorMessages.concat([{ role: "assistant", content: fullText }]));
        updateSessionEntry(sessionFile, nextFingerprint, id, Date.now(), messagesLength);
      }
    } catch {
      // 忽略映射写入失败。
    }
  };
  // 处理一行 stream-json 输出。
  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.session_id === "string" && obj.session_id !== "") {
      if ((obj.type === "system" && obj.subtype === "init") || obj.type === "result") {
        sessionId = obj.session_id;
        recordSession(sessionId);
      }
    }
    if (obj.type === "assistant" && obj.message) {
      const content = obj.message.content;
      if (typeof content === "string") {
        emitText(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block) continue;
          if (block.type === "text" && typeof block.text === "string") {
            emitText(block.text);
          } else if (block.type === "tool_use") {
            emitText(formatToolProgress(block));
          }
        }
      }
    }
  };
  await new Promise((resolve) => {
    resolveDone = resolve;
    let childClosed = false;
    // 子进程结束后的统一收尾。
    const onChildDone = (code, errorMessage) => {
      if (childClosed) return;
      childClosed = true;
      clearKeepalive();
      clearTimeoutTimer();
      if (lineBuffer.trim()) {
        const rest = lineBuffer;
        lineBuffer = "";
        handleLine(rest);
      }
      release();
      if (aborted || finished) {
        settle();
        return;
      }
      if (sessionId !== "") recordSession(sessionId);
      if (errorMessage) {
        failResponse(errorMessage);
        settle();
        return;
      }
      if (code !== 0 && fullText.length === 0) {
        failResponse("Claude 进程异常退出（退出码 " + (code == null ? "未知" : code) + "）");
        settle();
        return;
      }
      if (isStream) finishStream();
      else sendFinal();
      settle();
    };
    let stdinText = "";
    try {
      const sessions = loadSessions(sessionFile);
      const existing = sessions[fingerprint];
      const previousCount = existing && typeof existing.message_count === "number" ? existing.message_count : null;
      const canResume = Boolean(existing && existing.session_id && previousCount !== null && previousCount === messagesLength - 2);
      const resumeId = canResume ? String(existing.session_id) : "";
      const leadText = options.lead ? fs.readFileSync(LEAD_PROTOCOL_PATH, "utf8") : undefined;
      const args = buildClaudeArgs(options, { leadText, sessionId: resumeId });
      stdinText = resumeId ? conversation.latestUser : buildFreshPrompt(conversation);
      const cwd = resolveWorkdir(systemText);
      const env = buildChildEnv(process.env);
      child = spawnImpl(CLAUDE_BIN, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      release();
      if (!finished && !aborted) {
        finished = true;
        clearKeepalive();
        sendJson(res, 502, errorPayload(protocol, "Claude 启动失败：" + (err && err.message ? err.message : String(err)), "api_error"));
      }
      settle();
      return;
    }
    clearTimeoutTimer();
    timeoutTimer = setTimeout(() => {
      if (finished || aborted) return;
      clearKeepalive();
      if (child && child.pid) killProcessTree(child.pid);
      release();
      failResponse("Claude 请求超时", 504);
      settle();
    }, resolveTimeoutMs(isStream));
    if (child.stdout && typeof child.stdout.on === "function") {
      child.stdout.on("data", (chunk) => {
        lineBuffer += chunk.toString("utf8");
        let index;
        while ((index = lineBuffer.indexOf("\n")) >= 0) {
          const line = lineBuffer.slice(0, index);
          lineBuffer = lineBuffer.slice(index + 1);
          handleLine(line);
        }
      });
      child.stdout.on("end", () => {
        if (!lineBuffer.trim()) return;
        const rest = lineBuffer;
        lineBuffer = "";
        handleLine(rest);
      });
    }
    if (child.stderr && typeof child.stderr.on === "function") {
      child.stderr.on("data", (chunk) => {
        stderrText += chunk.toString("utf8");
        if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
      });
    }
    child.on("error", (err) => {
      onChildDone(null, "Claude 进程启动失败：" + (err && err.message ? err.message : String(err)));
    });
    child.on("close", (code) => {
      onChildDone(code, null);
    });
    if (res && typeof res.on === "function") {
      res.on("close", () => {
        if (finished) return;
        aborted = true;
        clearKeepalive();
        clearTimeoutTimer();
        if (child && child.pid) killProcessTree(child.pid);
        release();
        settle();
      });
    }
    if (isStream) {
      keepaliveTimer = setInterval(() => {
        if (finished || aborted) return;
        startStream();
        res.write(": keepalive\n\n");
      }, KEEPALIVE_MS);
      if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();
    }
    if (child.stdin) {
      if (typeof child.stdin.on === "function") child.stdin.on("error", () => {});
      try {
        child.stdin.write(stdinText);
        child.stdin.end();
      } catch {
        // 忽略 stdin 写入失败，由进程退出事件收尾。
      }
    }
  });
}

module.exports = {
  runClaude,
  computeFingerprint,
  fingerprintForRequest,
  extractClientSessionId,
  computeHistoryFingerprint,
  scrubSecrets,
  extractSystemText,
  extractConversation,
  loadSessions,
  saveSessions: writeSessions,
  updateSessionEntry,
  resolveWorkdir,
  buildClaudeArgs,
  buildChildEnv,
  buildFreshPrompt,
  formatToolProgress,
  get spawnImpl() {
    return spawnImpl;
  },
  set spawnImpl(fn) {
    spawnImpl = fn;
  },
  mcpConfigPath,
  CLAUDE_BIN,
  LEAD_PROTOCOL_PATH,
  DEFAULT_SESSION_FILE,
  BUSY_MESSAGE,
};
