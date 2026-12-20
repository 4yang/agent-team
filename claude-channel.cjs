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
function keepaliveIntervalMs() { const n = Number(process.env.ELL_CLAUDE_KEEPALIVE_MS); return Number.isFinite(n) && n > 0 ? n : 15000; }
function progressIntervalMs() { const n = Number(process.env.ELL_CLAUDE_PROGRESS_MS); return Number.isFinite(n) && n > 0 ? n : 60000; }
function exitGraceMs() { const n = Number(process.env.ELL_CLAUDE_EXIT_GRACE_MS); return Number.isFinite(n) && n >= 0 ? n : 2000; }
function idleNoteMs() { const n = Number(process.env.ELL_CLAUDE_IDLE_NOTE_MS); return Number.isFinite(n) && n > 0 ? n : 300000; }

let spawnImpl = (...args) => defaultSpawn(...args);
const running = new Set();
const persistent = new Map();
const persistentAll = new Set();
function leadAutoDir() { return process.env.ELL_LEAD_AUTO_DIR || path.join(cfg.paths.runtime_root, "lead-auto"); }
function persistentStateFile() { return process.env.ELL_PERSISTENT_FILE || path.join(leadAutoDir(), "persistent.json"); }
function persistentTimersFile() { return process.env.ELL_TIMERS_FILE || path.join(leadAutoDir(), "timers.md"); }
function stallMs() { const n = Number(process.env.ELL_CLAUDE_STALL_MS); return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000; }
function recoveryDelayMs() { const n = Number(process.env.ELL_CLAUDE_RECOVERY_DELAY_MS); return Number.isFinite(n) && n >= 0 ? n : 5000; }
function cronWindowMs() { const n = Number(process.env.ELL_CLAUDE_CRON_WINDOW_MS); return Number.isFinite(n) && n >= 0 ? n : 3000; }
function interruptionGraceMs() { const n = Number(process.env.ELL_CLAUDE_INTERRUPT_GRACE_MS); return Number.isFinite(n) && n >= 0 ? n : 15000; }
function recoveryWindowMs() { const n = Number(process.env.ELL_CLAUDE_RECOVERY_WINDOW_MS); return Number.isFinite(n) && n > 0 ? n : 60 * 60 * 1000; }
function idleReapMs() {
  const n = Number(process.env.ELL_CLAUDE_IDLE_REAP_MS);
  return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000;
}

function persistentStateSnapshot(entry) {
  return {
    fingerprint: entry.fingerprint,
    pid: entry.child && entry.child.pid ? Number(entry.child.pid) : null,
    sessionId: entry.sessionId || "",
    lastMessageCount: entry.lastMessageCount == null ? null : entry.lastMessageCount,
    lastReplyText: entry.lastReplyText || "",
    lastUserReplyText: entry.lastUserReplyText || "",
    lastUserAt: entry.lastUserAt || 0,
    model: entry.model || "",
    workdir: entry.workdir || "",
    sessionFile: entry.sessionFile || DEFAULT_SESSION_FILE,
    clientSession: Boolean(entry.clientSession),
    clientSessionId: entry.clientSessionId || "",
    autoBuffer: entry.autoBuffer || [],
    autoDropped: entry.autoDropped || 0,
    stallTriggers: entry.stallTriggers || [],
    recoveryTriggers: entry.recoveryTriggers || [],
    options: { model: entry.model || "opus", lead: true, protocol: entry.protocol || "openai", stream: Boolean(entry.stream), publicModel: entry.publicModel || entry.model || "opus" },
  };
}

function savePersistentState() {
  const snapshots = [];
  for (const entry of persistentAll) {
    if (!entry || entry.exited) continue;
    snapshots.push(persistentStateSnapshot(entry));
  }
  try {
    const file = persistentStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(snapshots, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } catch {}
}

function loadPersistentState() {
  try {
    const raw = JSON.parse(fs.readFileSync(persistentStateFile(), "utf8"));
    return Array.isArray(raw) ? raw : Object.values(raw || {});
  } catch { return []; }
}

function hasValidTimers(now = Date.now()) {
  let text;
  try { text = fs.readFileSync(persistentTimersFile(), "utf8"); } catch { return false; }
  const dates = String(text).match(/\b20\d{2}[-\/]\d{1,2}[-\/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?/g) || [];
  if (!dates.length) return false;
  return dates.some((value) => {
    const parsed = Date.parse(value.replace(/\//g, "-"));
    return Number.isFinite(parsed) && parsed >= now - 60 * 1000;
  });
}

function persistentRemember(entry) { try { savePersistentState(); } catch {} }

// 把消息内容转成纯文本。
const LEAD_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
function leadImageDir() { return process.env.ELL_LEAD_IMAGE_DIR || path.join(cfg.paths.runtime_root, "lead-images"); }

function saveLeadImage(data, mediaType) {
  try {
    let bytes;
    if (Buffer.isBuffer(data)) {
      bytes = data;
    } else {
      const encoded = String(data == null ? "" : data).replace(/\s/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1 || (encoded.includes("=") && encoded.length % 4 !== 0)) {
        return "[图片无法保存：base64 格式无效]";
      }
      const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
      const estimatedBytes = Math.floor(encoded.length * 3 / 4) - padding;
      if (estimatedBytes > LEAD_IMAGE_MAX_BYTES) {
        return "[图片过大未保存：约 " + Math.ceil(estimatedBytes / (1024 * 1024)) + " MB]";
      }
      bytes = Buffer.from(encoded, "base64");
    }
    if (bytes.length > LEAD_IMAGE_MAX_BYTES) {
      return "[图片过大未保存：约 " + Math.ceil(bytes.length / (1024 * 1024)) + " MB]";
    }
    const type = String(mediaType || "").toLowerCase().split(";")[0].trim();
    const extension = type === "image/png" ? "png"
      : type === "image/jpeg" ? "jpg"
        : type === "image/gif" ? "gif"
          : type === "image/webp" ? "webp" : "bin";
    const name = crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 16) + "." + extension;
    const file = path.join(leadImageDir(), name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, bytes, { flag: "wx" });
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
    return "[图片已存为文件，请用 Read 工具查看：" + file.replace(/\\/g, "/") + "]";
  } catch (err) {
    const reason = String(err && err.message ? err.message : "写入失败").replace(/[\r\n]+/g, " ").slice(0, 120);
    return "[图片无法保存：" + (reason || "写入失败") + "]";
  }
}

function imageBlockToText(block) {
  let mediaType = "";
  let data = null;
  let url = "";
  if (block.type === "image_url") {
    const imageUrl = block.image_url;
    url = typeof imageUrl === "string" ? imageUrl : imageUrl && typeof imageUrl.url === "string" ? imageUrl.url : "";
  } else if (block.type === "input_image") {
    const imageUrl = block.image_url;
    url = typeof imageUrl === "string" ? imageUrl : imageUrl && typeof imageUrl.url === "string" ? imageUrl.url : "";
  } else if (block.type === "image" && block.source) {
    const source = block.source;
    if (source.type === "base64") {
      mediaType = source.media_type || "";
      data = source.data;
    } else if (source.type === "url") {
      url = source.url || "";
    }
  }
  if (typeof url === "string" && /^https?:\/\//i.test(url)) return "[图片链接：" + url + "]";
  if (typeof url === "string" && /^data:/i.test(url)) {
    const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(url);
    if (!match) return "[图片无法保存：data URL 格式无效]";
    mediaType = match[1] || mediaType;
    if (match[2]) data = match[3];
    else {
      try { data = Buffer.from(decodeURIComponent(match[3]), "utf8"); }
      catch { return "[图片无法保存：data URL 编码无效]"; }
    }
  }
  if (data == null) return "[图片无法保存：缺少图片数据或链接]";
  return saveLeadImage(data, mediaType);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && (block.type === "text" || block.type === "input_text") && typeof block.text === "string") {
        parts.push(block.text);
      } else if (block && (block.type === "image_url" || block.type === "input_image" || block.type === "image")) {
        parts.push(imageBlockToText(block));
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
    ...(options.persistent ? ["--input-format", "stream-json"] : []),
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
async function runClaudeOneShot(opts, req, res) {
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
  let lastEmitAt = Date.now();
  let lastProgress = "思考中";
  let lastActivityAt = Date.now();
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
    lastEmitAt = Date.now();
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
  let finishFromResult = null;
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
      lastActivityAt = Date.now();
      const content = obj.message.content;
      if (typeof content === "string") {
        emitText(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block) continue;
          if (block.type === "text" && typeof block.text === "string") {
            if (block.text.trim() !== "") {
              lastProgress = "输出说明：" + block.text.replace(/\s+/g, " ").trim().slice(0, 30);
            }
            emitText(block.text);
          } else if (block.type === "tool_use") {
            const progress = formatToolProgress(block);
            lastProgress = progress.trim() || "思考中";
            emitText(progress);
          }
        }
      }
    }
    if (obj.type === "result") finishFromResult(obj);
  };
  await new Promise((resolve) => {
    resolveDone = resolve;
    let childClosed = false;
    let exitTimer = null;
    const finishSuccessful = () => {
      if (aborted || finished) {
        settle();
        return;
      }
      if (sessionId !== "") recordSession(sessionId);
      if (isStream) finishStream();
      else sendFinal();
      settle();
    };
    finishFromResult = (result) => {
      if (childClosed || finished || aborted) return;
      childClosed = true;
      clearKeepalive();
      clearTimeoutTimer();
      release();
      if (result && result.is_error && fullText.length === 0) {
        failResponse(result.result || "Claude 返回错误");
        settle();
        return;
      }
      finishSuccessful();
    };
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
      finishSuccessful();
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
    child.on("exit", (code) => {
      if (childClosed || finished || exitTimer) return;
      exitTimer = setTimeout(() => {
        exitTimer = null;
        if (!childClosed && !finished) onChildDone(code, null);
      }, exitGraceMs());
      if (typeof exitTimer.unref === "function") exitTimer.unref();
    });
    child.on("close", (code) => {
      if (exitTimer) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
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
        if (Date.now() - lastEmitAt >= progressIntervalMs()) {
          const minutes = Math.max(1, Math.floor((Date.now() - createdAt * 1000) / 60000));
          const idleMinutes = Math.max(1, Math.floor((Date.now() - lastActivityAt) / 60000));
          const idleNote = Date.now() - lastActivityAt >= idleNoteMs()
            ? "；已 " + idleMinutes + " 分钟没有新动作"
            : "";
          emitText("\n（仍在处理，已用 " + minutes + " 分钟" + idleNote + "；最近一步：" + lastProgress + "）\n");
        }
        res.write(": keepalive\n\n");
      }, keepaliveIntervalMs());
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

// 常驻群主进程的响应、自动轮和生命周期管理。
function persistentLocalTime(value = Date.now()) {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}

function persistentStableKey(model, req, body) {
  const conversation = extractConversation(body);
  return crypto.createHash("sha1").update(String(model || "") + "\0system\0" + extractSystemText(body) + "\0first-user\0" + String(conversation.firstUser || ""), "utf8").digest("hex");
}

function persistentAutoFile(entry) {
  const key = entry.sessionId || entry.fingerprint;
  return path.join(leadAutoDir(), String(key || entry.fingerprint).replace(/[^A-Za-z0-9._-]/g, "_") + ".md");
}

function appendPersistentAutoRound(entry, text, at = Date.now()) {
  const file = persistentAutoFile(entry);
  const body = String(text || "").trim() || "（本轮没有文字输出）";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, "## " + new Date(at).toISOString() + "（本地 " + persistentLocalTime(at) + "）\n\n" + body + "\n\n", "utf8");
  } catch {}
}

function persistentChildAlive(entry) { return Boolean(entry && entry.child && !entry.exited && !entry.reaping); }

function removePersistentEntry(entry) {
  if (!entry) return;
  for (const name of ["idleTimer", "reapTimer", "interruptTimer", "stallTimer", "recoverTimer"]) {
    if (entry[name]) { clearTimeout(entry[name]); clearInterval(entry[name]); entry[name] = null; }
  }
  if (persistent.get(entry.fingerprint) === entry) persistent.delete(entry.fingerprint);
  persistentAll.delete(entry);
}

function persistentScheduleIdleReap(entry) {
  if (!entry || entry.exited || entry.reaping) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  const wait = entry.busy ? 5000 : Math.max(1, idleReapMs() - Math.max(0, Date.now() - entry.lastUserAt));
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (!persistent.has(entry.fingerprint) || entry.exited) return;
    if (entry.busy) { persistentScheduleIdleReap(entry); return; }
    const remaining = idleReapMs() - (Date.now() - entry.lastUserAt);
    if (remaining > 0) { persistentScheduleIdleReap(entry); return; }
    entry.reaping = true;
    try { if (entry.child && entry.child.stdin) entry.child.stdin.end(); } catch {}
    entry.reapTimer = setTimeout(() => {
      killProcessTree(entry.child && entry.child.pid);
      entry.exited = true;
      removePersistentEntry(entry);
      persistentRemember(entry);
    }, 10000);
    if (entry.reapTimer.unref) entry.reapTimer.unref();
  }, wait);
  if (entry.idleTimer.unref) entry.idleTimer.unref();
}

function persistentWriteInterrupt(entry) {
  if (!entry || !persistentChildAlive(entry) || !entry.busy) return;
  try { entry.child.stdin.write(JSON.stringify({ type: "control_request", request_id: crypto.randomBytes(8).toString("hex"), request: { subtype: "interrupt" } }) + "\n"); } catch {}
}

function persistentStartStallTimer(entry) {
  if (!entry) return;
  if (entry.stallTimer) clearTimeout(entry.stallTimer);
  entry.stallTimer = setTimeout(() => persistentStall(entry), stallMs());
  if (entry.stallTimer.unref) entry.stallTimer.unref();
}

function persistentTouchOutput(entry) {
  if (!entry) return;
  entry.lastStreamAt = Date.now();
  if (entry.busy) persistentStartStallTimer(entry);
}

function persistentDetachToAuto(entry, ctx, reason) {
  if (!entry || !ctx) return;
  if (entry.attached === ctx) entry.attached = null;
  ctx.aborted = true;
  ctx.clearTimers();
  entry.detachedUser = true;
  entry.detachedReason = reason || "";
  entry.roundKind = "auto";
  entry.busy = true;
  entry.autoRoundActive = true;
  entry.autoRoundAt = entry.autoRoundAt || Date.now();
  entry.autoRoundText = (entry.autoRoundText || "") + (ctx.userRoundText || ctx.fullText || "");
  persistentStartStallTimer(entry);
  ctx.settle();
}

function persistentInterruptEntry(entry, notice) {
  if (!entry || !persistentChildAlive(entry) || !entry.busy) return;
  entry.interrupting = true;
  entry.interruptKind = entry.roundKind;
  entry.interruptNotice = notice || entry.interruptNotice || "";
  persistentWriteInterrupt(entry);
  if (entry.interruptTimer) clearTimeout(entry.interruptTimer);
  entry.interruptTimer = setTimeout(() => {
    if (!entry.exited && entry.interrupting) persistentRebuildAfterInterrupt(entry);
  }, interruptionGraceMs());
  if (entry.interruptTimer.unref) entry.interruptTimer.unref();
}

function persistentStall(entry) {
  if (!entry || entry.exited || !entry.busy || entry.interrupting) return;
  entry.stallTriggers = entry.stallTriggers || [];
  const now = Date.now();
  entry.stallTriggers = entry.stallTriggers.filter((at) => now - at < recoveryWindowMs());
  if (entry.stallTriggers.length >= 3) { entry.stallSuppressed = (entry.stallSuppressed || 0) + 1; persistentRemember(entry); return; }
  entry.stallTriggers.push(now);
  if (entry.roundKind === "user" && entry.attached) {
    const stalledCtx = entry.attached;
    const stallNotice = "（上一步超过 " + Math.max(1, Math.round(stallMs() / 60000)) + " 分钟没有任何输出，已中断并换个做法在后台继续，结果下次告诉你）";
    stalledCtx.clearTimers();
    if (!stalledCtx.finished && !stalledCtx.aborted) {
      if (stalledCtx.isStream) { stalledCtx.emitText("\n" + stallNotice + "\n"); stalledCtx.finishStream(); }
      else { stalledCtx.fullText += stallNotice; stalledCtx.sendFinal(); }
    }
    persistentDetachToAuto(entry, stalledCtx, "上一步无输出被中断");
  }
  entry.pendingStallMessage = "[系统] 上一步超过 " + Math.max(1, Math.round(stallMs() / 60000)) + " 分钟没有任何输出，已被中断。不要重试同一条命令；换一种做法（写文件用 Write 工具、长命令放后台）继续完成刚才的任务。";
  persistentInterruptEntry(entry, "上一轮因连续无输出被中断");
}

function persistentRoundTimeout(entry, ctx) {
  if (!entry || !ctx || ctx.finished || ctx.aborted) return;
  ctx.timedOut = true;
  ctx.clearTimers();
  if (ctx.waitingForAuto) {
    if (!ctx.finished && !ctx.aborted) ctx.fail("Claude 请求超时", 504);
    if (entry.waiter === ctx) entry.waiter = null;
    ctx.settle();
    return;
  }
  const minutes = Math.max(1, Math.floor(resolveTimeoutMs(ctx.isStream) / 60000));
  const notice = "（这一轮已超过 " + minutes + " 分钟，我在后台继续做完，结果下次告诉你）";
  if (ctx.isStream) { ctx.emitText("\n" + notice + "\n"); ctx.finishStream(); }
  else { ctx.fullText += notice; ctx.sendFinal(); }
  persistentDetachToAuto(entry, ctx, "客户端请求超时");
}

function persistentPreface(entry, ctx) {
  if (entry.interruptNotice) ctx.emitText("（" + entry.interruptNotice + "；做到的位置已保存在后台记录中）\n");
  if (!entry.autoBuffer.length && !entry.autoDropped) { entry.interruptNotice = ""; return; }
  const rounds = entry.autoBuffer.slice(-5);
  const latest = rounds[rounds.length - 1] || { at: Date.now(), text: "" };
  let out = "（你不在时我自动推进了 " + (entry.autoBuffer.length + entry.autoDropped) + " 轮，最近一轮 " + persistentLocalTime(latest.at) + "）\n";
  if (entry.autoDropped) out += "\n（更早的 " + entry.autoDropped + " 轮已写入 " + persistentAutoFile(entry) + "）\n";
  for (let i = 0; i < rounds.length; i++) {
    const round = rounds[i];
    let text = Array.from(String(round.text || ""));
    if (text.length > 1200) text = text.slice(0, 1200).concat(["……（全文见自动记录文件）"]);
    out += "\n[自动第" + (entry.autoDropped + i + 1) + "轮 " + persistentLocalTime(round.at) + "]\n" + text.join("") + "\n";
  }
  const chars = Array.from(out);
  ctx.emitText(chars.length > 6000 ? chars.slice(0, 5980).join("") + "……（前言已截断，全文见自动记录文件）" : out);
  entry.interruptNotice = "";
}

function persistentMakeContext(entry, options, req, res, body, conversation, messagesLength) {
  const protocol = options.protocol === "anthropic" ? "anthropic" : "openai";
  const isStream = Boolean(options.stream);
  const responseId = protocol === "anthropic" ? "msg_" + crypto.randomBytes(12).toString("hex") : "chatcmpl-" + crypto.randomBytes(12).toString("hex");
  const createdAt = Math.floor(Date.now() / 1000);
  const ctx = { entry, options, req, res, body, conversation, messagesLength, protocol, isStream, responseId, createdAt, fullText: "", userRoundText: "", userRoundStarted: false, userOutputStarted: false, started: false, finished: false, aborted: false, openaiContentSent: false, lastEmitAt: Date.now(), lastProgress: "思考中", keepaliveTimer: null, timeoutTimer: null, resolveDone: null, settled: false, waitingForAuto: false, timedOut: false, uuid: crypto.randomUUID() };
  ctx.settle = () => { if (!ctx.settled && ctx.resolveDone) { ctx.settled = true; const fn = ctx.resolveDone; ctx.resolveDone = null; fn(); } };
  ctx.clearTimers = () => { if (ctx.keepaliveTimer) clearInterval(ctx.keepaliveTimer); if (ctx.timeoutTimer) clearTimeout(ctx.timeoutTimer); ctx.keepaliveTimer = null; ctx.timeoutTimer = null; };
  ctx.writeEvent = (name, payload) => { try { res.write("event: " + name + "\ndata: " + JSON.stringify(payload) + "\n\n"); } catch {} };
  ctx.startStream = () => {
    if (ctx.started || ctx.aborted) return;
    ctx.started = true;
    try {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
      if (protocol === "anthropic") { ctx.writeEvent("message_start", { type: "message_start", message: { id: responseId, type: "message", role: "assistant", model: options.publicModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }); ctx.writeEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }); }
    } catch {}
  };
  ctx.emitText = (text) => {
    if (text == null || String(text) === "" || ctx.aborted || ctx.finished) return;
    const piece = String(text); ctx.fullText += piece; ctx.lastEmitAt = Date.now();
    if (!isStream) return;
    ctx.startStream();
    try {
      if (protocol === "anthropic") ctx.writeEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } });
      else { const delta = ctx.openaiContentSent ? { content: piece } : { role: "assistant", content: piece }; ctx.openaiContentSent = true; res.write("data: " + JSON.stringify({ id: responseId, object: "chat.completion.chunk", created: createdAt, model: options.publicModel, choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n"); }
    } catch {}
  };
  ctx.finishStream = () => {
    if (ctx.finished || ctx.aborted) return;
    ctx.startStream();
    try {
      if (protocol === "anthropic") { ctx.writeEvent("content_block_stop", { type: "content_block_stop", index: 0 }); ctx.writeEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }); ctx.writeEvent("message_stop", { type: "message_stop" }); }
      else { if (!ctx.openaiContentSent) { res.write("data: " + JSON.stringify({ id: responseId, object: "chat.completion.chunk", created: createdAt, model: options.publicModel, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }) + "\n\n"); ctx.openaiContentSent = true; } res.write("data: " + JSON.stringify({ id: responseId, object: "chat.completion.chunk", created: createdAt, model: options.publicModel, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n"); }
      res.end();
    } catch {}
    ctx.finished = true; ctx.clearTimers();
  };
  ctx.sendFinal = () => {
    if (ctx.finished || ctx.aborted) return;
    ctx.finished = true; ctx.clearTimers();
    if (protocol === "anthropic") sendJson(res, 200, { id: responseId, type: "message", role: "assistant", model: options.publicModel, content: [{ type: "text", text: ctx.fullText }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } });
    else sendJson(res, 200, { id: responseId, object: "chat.completion", created: createdAt, model: options.publicModel, choices: [{ index: 0, message: { role: "assistant", content: ctx.fullText }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  };
  ctx.fail = (message, status = 502) => {
    if (ctx.finished || ctx.aborted) return;
    if (!ctx.isStream || !ctx.started) { ctx.finished = true; ctx.clearTimers(); sendJson(res, status, errorPayload(protocol, scrubSecrets(message), "api_error")); }
    else { ctx.emitText("\n> [错误] " + scrubSecrets(message) + "\n"); ctx.finishStream(); }
  };
  ctx.startTimers = () => {
    ctx.timeoutTimer = setTimeout(() => persistentRoundTimeout(entry, ctx), resolveTimeoutMs(isStream));
    if (ctx.timeoutTimer.unref) ctx.timeoutTimer.unref();
    persistentStartStallTimer(entry);
    if (!isStream) return;
    ctx.keepaliveTimer = setInterval(() => { if (ctx.finished || ctx.aborted) return; ctx.startStream(); if (Date.now() - ctx.lastEmitAt >= progressIntervalMs()) { const minutes = Math.max(1, Math.floor((Date.now() - createdAt * 1000) / 60000)); ctx.emitText("\n（仍在处理，已用 " + minutes + " 分钟；最近一步：" + ctx.lastProgress + "）\n"); } try { res.write(": keepalive\n\n"); } catch {} }, keepaliveIntervalMs());
    if (ctx.keepaliveTimer.unref) ctx.keepaliveTimer.unref();
  };
  return ctx;
}

function persistentRecordSession(entry, ctx, id) {
  if (!id) return;
  entry.sessionId = id;
  if (!ctx) return;
  try {
    updateSessionEntry(entry.sessionFile, entry.fingerprint, id, Date.now(), ctx.messagesLength);
    if (extractClientSessionId(ctx.req, ctx.body) === "") {
      const prior = Array.isArray(ctx.body && ctx.body.messages) ? ctx.body.messages : [];
      updateSessionEntry(entry.sessionFile, hashMessages(ctx.options.model, prior.concat([{ role: "assistant", content: ctx.fullText }])), id, Date.now(), ctx.messagesLength);
    }
  } catch {}
}

function persistentRenderBlocks(entry, ctx, content) {
  const pieces = [];
  if (typeof content === "string") pieces.push(content);
  else if (Array.isArray(content)) for (const block of content) {
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") { if (block.text.trim() && ctx) ctx.lastProgress = "输出说明：" + block.text.replace(/\s+/g, " ").trim().slice(0, 30); pieces.push(block.text); }
    else if (block.type === "tool_use") { const progress = formatToolProgress(block); if (ctx) ctx.lastProgress = progress.trim() || "思考中"; pieces.push(progress); }
  }
  for (const piece of pieces) {
    if (entry.autoRoundActive) entry.autoRoundText += piece;
    if (entry.roundKind === "user" && entry.attached && ctx && entry.attached === ctx) { ctx.userOutputStarted = true; ctx.userRoundText += piece; ctx.emitText(piece); }
  }
}

function persistentFinishAutoRound(entry) {
  if (!entry.autoRoundActive) return;
  const at = entry.autoRoundAt || Date.now();
  persistentStoreAutoRound(entry, entry.autoRoundText, at);
  entry.autoRoundActive = false; entry.autoRoundText = ""; entry.autoRoundAt = 0;
  if (entry.stallTimer) { clearTimeout(entry.stallTimer); entry.stallTimer = null; }
  persistentRemember(entry);
}

function persistentStoreAutoRound(entry, text, at = Date.now()) {
  entry.autoBuffer.push({ at, text: String(text || "") });
  appendPersistentAutoRound(entry, text, at);
  while (entry.autoBuffer.length > 5) { entry.autoBuffer.shift(); entry.autoDropped += 1; }
}

function persistentStartUserRound(entry, ctx) {
  entry.busy = true; entry.roundKind = "user"; entry.currentMessagesLength = ctx.messagesLength; entry.attached = ctx; entry.detachedUser = false; entry.detachedCompleted = false; entry.cronPending = false; ctx.waitingForAuto = false; ctx.userRoundStarted = true; entry.lastUserAt = Date.now(); persistentScheduleIdleReap(entry); persistentPreface(entry, ctx); ctx.startTimers(); persistentRemember(entry);
  const content = entry.firstInputSent ? ctx.conversation.latestUser : (entry.resumeId ? ctx.conversation.latestUser : buildFreshPrompt(ctx.conversation));
  entry.firstInputSent = true;
  entry.activeUuid = ctx.uuid;
  try { entry.child.stdin.write(JSON.stringify({ type: "user", uuid: ctx.uuid, message: { role: "user", content } }) + "\n"); }
  catch (err) { entry.attached = null; entry.busy = false; entry.roundKind = ""; ctx.fail("Claude stdin 写入失败：" + (err && err.message ? err.message : String(err))); ctx.settle(); persistentRemember(entry); }
}

function persistentStartWaiting(entry, ctx) {
  entry.waiter = ctx; ctx.waitingForAuto = true; ctx.startTimers(); ctx.emitText("（正在执行一轮定时推进，完成后马上处理你的消息）\n");
}

function persistentFinishUserRound(entry, result) {
  const ctx = entry.attached;
  if (!ctx) { entry.busy = false; entry.roundKind = ""; return; }
  entry.attached = null; entry.busy = false; entry.roundKind = ""; entry.detachedUser = false;
  const ok = !(result && result.is_error) && ctx.userRoundStarted && ctx.userOutputStarted;
  if (!ok) ctx.fail((result && result.result) || "Claude 未产生用户轮输出");
  else {
    persistentRecordSession(entry, ctx, result && result.session_id ? result.session_id : entry.sessionId);
    entry.lastMessageCount = ctx.messagesLength; entry.lastReplyText = ctx.fullText; entry.lastUserReplyText = ctx.userRoundText;
    entry.autoBuffer = []; entry.autoDropped = 0;
    persistentRemember(entry);
    if (ctx.isStream) ctx.finishStream(); else ctx.sendFinal();
  }
  ctx.settle();
}

function persistentHandleResult(entry, result) {
  if (result && result.session_id && entry.roundKind === "user") persistentRecordSession(entry, entry.attached, result.session_id);
  if (entry.interrupting) {
    entry.interrupting = false; if (entry.interruptTimer) clearTimeout(entry.interruptTimer); entry.interruptTimer = null;
    const interruptedText = entry.autoRoundText;
    const wasDetachedUser = Boolean(entry.detachedUser);
    entry.autoRoundActive = false; entry.autoRoundText = ""; entry.autoRoundAt = 0; entry.busy = false; entry.roundKind = ""; entry.attached = null; entry.detachedUser = false; entry.detachedCompleted = true;
    if (interruptedText && entry.interruptKind === "auto") persistentStoreAutoRound(entry, interruptedText);
    if (entry.pendingStallMessage) {
      const message = entry.pendingStallMessage;
      entry.pendingStallMessage = "";
      entry.busy = true; entry.roundKind = "auto"; entry.autoRoundActive = true; entry.autoRoundAt = Date.now(); entry.autoRoundText = ""; entry.detachedUser = wasDetachedUser;
      try { entry.child.stdin.write(JSON.stringify({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: message } }) + "\n"); } catch {}
      persistentStartStallTimer(entry);
      return;
    }
    if (entry.waiter && !entry.waiter.aborted) { const ctx = entry.waiter; entry.waiter = null; persistentStartUserRound(entry, ctx); }
    persistentRemember(entry);
    return;
  }
  if (entry.roundKind === "auto" || entry.autoRoundActive) {
    const wasDetached = Boolean(entry.detachedUser);
    persistentFinishAutoRound(entry); entry.busy = false; entry.roundKind = ""; entry.cronPending = true; entry.detachedCompleted = wasDetached;
    if (entry.waiter && !entry.waiter.aborted) { const ctx = entry.waiter; entry.waiter = null; persistentStartUserRound(entry, ctx); }
    return;
  }
  if (entry.roundKind === "user") persistentFinishUserRound(entry, result);
}

function persistentBeginAuto(entry) {
  if (entry.busy || entry.interrupting || entry.autoRoundActive) return;
  entry.busy = true; entry.roundKind = "auto"; entry.autoRoundActive = true; entry.autoRoundAt = Date.now(); entry.autoRoundText = "";
  entry.cronPending = false;
  persistentStartStallTimer(entry);
}

function persistentHandleLine(entry, line) {
  const trimmed = String(line || "").trim(); if (!trimmed) return;
  let obj; try { obj = JSON.parse(trimmed); } catch { return; }
  if (!obj || typeof obj !== "object") return;
  // 只有真正的进展才重置卡死计时；tool_progress / system / rate_limit_event 这类心跳行在工具挂住时也会持续出现。
  if (obj.type === "assistant" || obj.type === "user" || obj.type === "result" || obj.type === "stream_event") persistentTouchOutput(entry);
  const lineUuid = obj.uuid || obj.user_uuid || obj.request_uuid || obj.request_id || "";
  if (lineUuid) entry.lastSeenUuid = String(lineUuid);
  // 真实 Claude Code 的每条输出都有自己的 uuid，不能用 uuid 区分用户轮与自动轮；只靠写入前的静默窗口（cronWindowMs）避开 Cron 空窗。
  if (!entry.busy && (obj.type === "assistant" || obj.type === "stream_event")) persistentBeginAuto(entry);
  if (typeof obj.session_id === "string" && obj.session_id && obj.type === "system" && obj.subtype === "init" && entry.roundKind === "user") persistentRecordSession(entry, entry.attached, obj.session_id);
  if (obj.type === "assistant" && obj.message) persistentRenderBlocks(entry, entry.roundKind === "user" ? entry.attached : null, obj.message.content);
  if (obj.type === "result") persistentHandleResult(entry, obj);
}

function persistentStopEntry(entry) {
  if (!entry || entry.exited || entry.reaping) return;
  const contexts = [entry.attached, entry.waiter].filter(Boolean);
  entry.attached = null;
  entry.waiter = null;
  for (const ctx of contexts) {
    if (!ctx.finished && !ctx.aborted) { ctx.clearTimers(); ctx.fail("会话历史已改变，已重建 Claude 进程", 409); ctx.settle(); }
  }
  entry.reaping = true; entry.busy = false; entry.interrupting = false;
  try { if (entry.child && entry.child.stdin) entry.child.stdin.end(); } catch {}
  killProcessTree(entry.child && entry.child.pid);
  entry.exited = true;
  removePersistentEntry(entry);
  persistentRemember(entry);
}

function persistentScheduleRecovery(entry) {
  if (!entry || entry.recoverTimer) return;
  const now = Date.now();
  entry.recoveryTriggers = (entry.recoveryTriggers || []).filter((at) => now - at < recoveryWindowMs());
  if (entry.recoveryTriggers.length >= 3 || now - (entry.lastUserAt || 0) > 24 * 60 * 60 * 1000) {
    persistentRemember(entry);
    return;
  }
  entry.recoveryTriggers.push(now);
  entry.recoverTimer = setTimeout(() => {
    entry.recoverTimer = null;
    persistentRecoverEntry(entry);
  }, recoveryDelayMs());
  if (entry.recoverTimer.unref) entry.recoverTimer.unref();
  persistentRemember(entry);
}

function persistentRecoverEntry(entry) {
  if (!entry || entry.rebuilding) return;
  const options = entry.options || { model: entry.model, lead: true, protocol: entry.protocol, stream: Boolean(entry.stream), publicModel: entry.publicModel };
  const req = entry.req || {};
  const body = entry.body || { messages: [] };
  const conversation = entry.conversation || extractConversation(body);
  const old = entry;
  old.rebuilding = true;
  removePersistentEntry(old);
  let replacement;
  try {
    replacement = persistentSpawn(options, req, body, conversation, old.fingerprint, old.sessionFile, old.lastMessageCount || 0, old.sessionId || old.resumeId || "", old);
  } catch (error) {
    old.recoveryError = String(error && error.message || error);
    persistentRemember(old);
    return;
  }
  replacement.recoveryNotice = "[系统] 进程意外退出已恢复；先用 CronList 对照 " + persistentTimersFile() + " 补建定时，再继续未完成的工作。";
  replacement.busy = true; replacement.roundKind = "auto"; replacement.autoRoundActive = true; replacement.autoRoundAt = Date.now(); replacement.autoRoundText = "";
  try { replacement.child.stdin.write(JSON.stringify({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: replacement.recoveryNotice } }) + "\n"); } catch {}
  persistentStartStallTimer(replacement);
}

function persistentAttachChild(entry) {
  const child = entry.child; let lineBuffer = "";
  if (child.stdin && child.stdin.on) child.stdin.on("error", (err) => { entry.stdinError = err; });
  if (child.stdout && child.stdout.on) {
    child.stdout.on("data", (chunk) => { lineBuffer += chunk.toString("utf8"); let index; while ((index = lineBuffer.indexOf("\n")) >= 0) { const line = lineBuffer.slice(0, index); lineBuffer = lineBuffer.slice(index + 1); persistentHandleLine(entry, line); } });
    child.stdout.on("end", () => { if (lineBuffer.trim()) persistentHandleLine(entry, lineBuffer); lineBuffer = ""; });
  }
  if (child.stderr && child.stderr.on) child.stderr.on("data", (chunk) => { entry.stderrText = (entry.stderrText + chunk.toString("utf8")).slice(-4000); });
  const done = (code, errorMessage) => {
    if (entry.exited) return;
    entry.exited = true; entry.busy = false;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.reapTimer) clearTimeout(entry.reapTimer);
    if (entry.interruptTimer) clearTimeout(entry.interruptTimer);
    if (entry.stallTimer) clearTimeout(entry.stallTimer);
    const ctx = entry.attached || entry.waiter; entry.attached = null; entry.waiter = null;
    if (ctx && !ctx.finished && !ctx.aborted) { ctx.clearTimers(); const detail = errorMessage || (entry.stderrText ? "Claude 进程异常退出：" + entry.stderrText : "Claude 进程已退出，退出码 " + (code == null ? "未知" : code) + "。"); ctx.fail(detail); ctx.settle(); }
    if (!entry.expectedExit && !entry.rebuilding && !entry.reaping && !entry.stopping) {
      persistentScheduleRecovery(entry);
    } else {
      removePersistentEntry(entry);
      persistentRemember(entry);
    }
    if (!entry.recoverTimer && persistent.get(entry.fingerprint) === entry) persistent.delete(entry.fingerprint);
  };
  child.on("error", (err) => done(null, "Claude 进程启动失败：" + (err && err.message ? err.message : String(err))));
  child.on("close", (code) => done(code, null));
}

function persistentSpawn(options, req, body, conversation, fingerprint, sessionFile, messagesLength, forcedResumeId = "", saved = null) {
  for (const old of persistentAll) if (old.fingerprint === fingerprint && old.recoverTimer) { clearTimeout(old.recoverTimer); old.recoverTimer = null; }
  const sessions = loadSessions(sessionFile); const existing = sessions[fingerprint];
  const previousCount = existing && typeof existing.message_count === "number" ? existing.message_count : null;
  const canResume = Boolean(forcedResumeId || (existing && existing.session_id && previousCount !== null && previousCount === messagesLength - 2));
  const resumeId = forcedResumeId || (canResume ? String(existing.session_id) : "");
  const args = buildClaudeArgs(options, { sessionId: resumeId, persistent: true });
  const child = spawnImpl(CLAUDE_BIN, args, { cwd: resolveWorkdir(extractSystemText(body)), env: buildChildEnv(process.env), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const entry = { fingerprint, child, sessionId: resumeId || (saved && saved.sessionId) || "", clientSession: Boolean(extractClientSessionId(req, body)), clientSessionId: extractClientSessionId(req, body) || (saved && saved.clientSessionId) || "", currentMessagesLength: null, busy: false, attached: null, waiter: null, autoBuffer: (saved && saved.autoBuffer) || [], autoDropped: (saved && saved.autoDropped) || 0, lastUserAt: (saved && saved.lastUserAt) || Date.now(), lastMessageCount: previousCount == null && saved ? saved.lastMessageCount : previousCount, lastReplyText: (saved && saved.lastReplyText) || "", lastUserReplyText: (saved && saved.lastUserReplyText) || "", sessionFile, resumeId, firstInputSent: Boolean(resumeId), exited: false, reaping: false, interrupting: false, interruptKind: "", autoRoundActive: false, autoRoundText: "", autoRoundAt: 0, roundKind: "", stderrText: "", model: options.model, protocol: options.protocol || "openai", stream: Boolean(options.stream), publicModel: options.publicModel || options.model, workdir: resolveWorkdir(extractSystemText(body)), stallTriggers: (saved && saved.stallTriggers) || [], recoveryTriggers: (saved && saved.recoveryTriggers) || [], cronPending: false, detachedCompleted: false };
  persistent.set(fingerprint, entry); persistentAll.add(entry); persistentAttachChild(entry); persistentScheduleIdleReap(entry); persistentRemember(entry); return entry;
}

function persistentRebuildAfterInterrupt(entry) {
  if (!entry || entry.exited) return;
  const waiter = entry.waiter;
  const options = entry.options || { model: entry.model, lead: true, protocol: entry.protocol, stream: waiter ? waiter.isStream : Boolean(entry.stream), publicModel: entry.publicModel };
  const req = entry.req || {};
  const body = entry.body || { messages: [] };
  const conversation = entry.conversation || extractConversation(body);
  const fingerprint = entry.fingerprint;
  const sessionFile = entry.sessionFile;
  const resumeId = entry.sessionId || entry.resumeId || "";
  try { if (entry.child && entry.child.stdin) entry.child.stdin.end(); } catch {}
  killProcessTree(entry.child && entry.child.pid);
  entry.exited = true; entry.reaping = true; entry.interrupting = false; entry.busy = false; entry.attached = null; entry.waiter = null;
  removePersistentEntry(entry);
  let replacement;
  try {
    replacement = persistentSpawn(options, req, body, conversation, fingerprint, sessionFile, entry.currentMessagesLength || 0, resumeId, entry);
  } catch (error) {
    if (waiter && !waiter.finished && !waiter.aborted) { waiter.fail("Claude 重建失败：" + String(error && error.message || error), 502); waiter.settle(); }
    return;
  }
  replacement.interruptNotice = entry.interruptNotice || "上一轮已被新消息打断";
  replacement.waiter = waiter;
  if (waiter && !waiter.aborted) { replacement.waiter = null; persistentStartUserRound(replacement, waiter); }
}

function persistentReplyMatches(entry, conversation, messagesLength) {
  if (entry.busy && entry.roundKind === "user" && messagesLength === entry.currentMessagesLength) return true;
  if (entry.lastMessageCount == null) return false;
  let historyAssistant = "";
  for (let i = conversation.history.length - 1; i >= 0; i--) if (conversation.history[i].kind === "assistant") { historyAssistant = conversation.history[i].text; break; }
  if (messagesLength !== entry.lastMessageCount + 2) return false;
  if (!historyAssistant) return false;
  const got = String(historyAssistant).trim(); const expected = String(entry.lastReplyText || "").trim(); const userOnly = String(entry.lastUserReplyText || "").trim();
  return got === expected || got.endsWith(userOnly) || got === userOnly;
}

function persistentNextFingerprint(base) {
  if (!persistent.has(base)) return base;
  let n = 2;
  while (persistent.has(base + "#" + n)) n += 1;
  return base + "#" + n;
}

async function persistentWaitForCronWindow(entry) {
  if (!entry || !entry.cronPending || entry.busy) return;
  const until = Date.now() + cronWindowMs();
  while (entry.cronPending && !entry.busy && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, until - Date.now())));
  }
}

async function runPersistentLead(options, req, res) {
  const body = options.body && typeof options.body === "object" && !Array.isArray(options.body) ? options.body : {};
  const conversation = extractConversation(body);
  const baseFingerprint = persistentStableKey(options.model, req, body);
  const sessionFile = options.sessionFile || DEFAULT_SESSION_FILE;
  const messagesLength = Array.isArray(body.messages) ? body.messages.length : 0;
  const requestClientId = extractClientSessionId(req, body);
  const requireClientSession = routerCfg.persistent_require_client_session !== false;
  let candidates = requireClientSession && !requestClientId
    ? []
    : Array.from(persistent.entries()).filter(([key]) => key === baseFingerprint || key.startsWith(baseFingerprint + "#"));
  if (requestClientId) candidates = candidates.filter(([, value]) => !value.clientSessionId || value.clientSessionId === requestClientId);
  candidates.sort((a, b) => a[0].localeCompare(b[0]));
  let entry = candidates.map(([, value]) => value).find((value) => persistentChildAlive(value) && persistentReplyMatches(value, conversation, messagesLength));
  if (!entry && requestClientId) entry = Array.from(persistent.values()).find((value) => persistentChildAlive(value) && value.clientSessionId === requestClientId && (value.detachedUser || value.detachedCompleted));
  if (!entry && (!requireClientSession || requestClientId)) entry = persistent.get(baseFingerprint);
  if (entry && entry.clientSessionId && requestClientId && entry.clientSessionId !== requestClientId) {
    if (entry.busy || entry.lastMessageCount == null) entry = null;
    else { persistentStopEntry(entry); entry = null; }
  }
  if (entry && !persistentChildAlive(entry)) { persistent.delete(entry.fingerprint); entry = null; }
  if (entry && entry.busy && entry.roundKind === "user" && messagesLength === entry.currentMessagesLength) {
    const protocol = options.protocol === "anthropic" ? "anthropic" : "openai";
    sendJson(res, 429, errorPayload(protocol, BUSY_MESSAGE, "rate_limit_error"));
    return;
  }
  if (entry && entry.busy && entry.waiter) {
    const protocol = options.protocol === "anthropic" ? "anthropic" : "openai";
    sendJson(res, 429, errorPayload(protocol, "上一条消息还在排队，请稍后再发", "rate_limit_error"));
    return;
  }
  if (entry && !entry.detachedUser && !entry.detachedCompleted && !persistentReplyMatches(entry, conversation, messagesLength)) {
    if (entry.busy || entry.lastMessageCount == null) {
      entry = null;
    } else {
      persistentStopEntry(entry);
      entry = null;
    }
  }
  if (!entry) {
    const key = persistentNextFingerprint(baseFingerprint);
    try { entry = persistentSpawn(options, req, body, conversation, key, sessionFile, messagesLength); }
    catch (err) { sendJson(res, 502, errorPayload(options.protocol, "Claude 启动失败：" + (err && err.message ? err.message : String(err)), "api_error")); return; }
  }
  entry.sessionFile = sessionFile; entry.options = options; entry.req = req; entry.body = body; entry.conversation = conversation; entry.model = options.model; entry.protocol = options.protocol || "openai"; entry.publicModel = options.publicModel || options.model; entry.workdir = resolveWorkdir(extractSystemText(body)); persistentRemember(entry);
  await persistentWaitForCronWindow(entry);
  const ctx = persistentMakeContext(entry, options, req, res, body, conversation, messagesLength);
  if (entry.busy && entry.detachedUser) {
    entry.waiter = ctx; ctx.waitingForAuto = true; ctx.startTimers(); ctx.emitText("（上一轮还在后台跑，我先停下它再处理你的新消息）\n");
    persistentInterruptEntry(entry, "上一轮被你的新消息打断");
  } else if (entry.roundKind === "user" && entry.busy) {
    sendJson(res, 429, errorPayload(ctx.protocol, BUSY_MESSAGE, "rate_limit_error"));
    return;
  } else if (entry.busy) {
    if (entry.waiter) { sendJson(res, 429, errorPayload(ctx.protocol, "上一条消息还在排队，请稍后再发", "rate_limit_error")); return; }
    persistentStartWaiting(entry, ctx);
  } else {
    persistentStartUserRound(entry, ctx);
  }
  if (res && res.on) res.on("close", () => {
    if (ctx.finished) { ctx.settle(); return; }
    if (ctx.aborted) { ctx.settle(); return; }
    ctx.clearTimers();
    if (entry.waiter === ctx) { entry.waiter = null; ctx.aborted = true; ctx.settle(); return; }
    if (entry.attached === ctx && entry.roundKind === "user" && entry.busy) {
      persistentDetachToAuto(entry, ctx, "客户端已断开");
      return;
    }
    ctx.aborted = true; ctx.settle();
  });
  return new Promise((resolve) => { ctx.resolveDone = resolve; if (ctx.aborted || ctx.finished) ctx.settle(); });
}

function listPersistent() { return Array.from(persistent.values()).map((entry) => ({ fingerprint: entry.fingerprint, sessionId: entry.sessionId || "", pid: entry.child && entry.child.pid, busy: Boolean(entry.busy), lastUserAt: entry.lastUserAt, autoBuffer: entry.autoBuffer.length })); }

function revivePersistent() {
  if (!routerCfg.persistent_lead) return [];
  const now = Date.now();
  if (!hasValidTimers(now)) return [];
  const revived = [];
  for (const saved of loadPersistentState()) {
    if (!saved || !saved.fingerprint || !saved.lastUserAt || now - saved.lastUserAt > 24 * 60 * 60 * 1000) continue;
    if (persistent.has(saved.fingerprint)) continue;
    const options = saved.options || { model: saved.model || "opus", lead: true, protocol: "openai", stream: false, publicModel: saved.model || "opus" };
    if (Number.isInteger(Number(saved.pid)) && Number(saved.pid) > 0 && Number(saved.pid) !== process.pid) {
      try { killProcessTree(Number(saved.pid)); } catch {}
    }
    const body = { messages: [{ role: "system", content: saved.workdir ? "工作目录 " + saved.workdir : "" }, { role: "user", content: "恢复未完成工作" }] };
    const req = {};
    const conversation = extractConversation(body);
    try {
      const entry = persistentSpawn(options, req, body, conversation, saved.fingerprint, saved.sessionFile || DEFAULT_SESSION_FILE, saved.lastMessageCount || 0, saved.sessionId || "", saved);
      entry.recoveryNotice = "[系统] 进程意外退出已恢复；先用 CronList 对照 " + persistentTimersFile() + " 补建定时，再继续未完成的工作。";
      entry.busy = true; entry.roundKind = "auto"; entry.autoRoundActive = true; entry.autoRoundAt = Date.now(); entry.autoRoundText = "";
      entry.options = options; entry.body = body; entry.req = req; entry.conversation = conversation;
      entry.child.stdin.write(JSON.stringify({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: entry.recoveryNotice } }) + "\n");
      persistentStartStallTimer(entry); revived.push(entry.fingerprint);
    } catch {}
  }
  return revived;
}

function stopAllPersistentChildren() {
  for (const entry of Array.from(persistentAll)) {
    try { entry.stopping = true; if (entry.child && entry.child.stdin) entry.child.stdin.end(); } catch {}
    try { killProcessTree(entry.child && entry.child.pid); } catch {}
    entry.exited = true;
    removePersistentEntry(entry);
  }
}

let signalStopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (signalStopping) return;
    signalStopping = true;
    stopAllPersistentChildren();
    process.removeAllListeners(signal);
    try { process.kill(process.pid, signal); } catch { process.exit(1); }
  });
}
process.on("exit", stopAllPersistentChildren);

async function runClaude(opts, req, res) {
  return opts && opts.lead && routerCfg.persistent_lead ? runPersistentLead(opts, req, res) : runClaudeOneShot(opts, req, res);
}

module.exports = {
  runClaude,
  revivePersistent,
  listPersistent,
  persistent,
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
  persistentPreface,
  removePersistentEntry,
  get spawnImpl() {
    return spawnImpl;
  },
  set spawnImpl(fn) {
    spawnImpl = fn;
  },
  CLAUDE_BIN,
  mcpConfigPath,
  LEAD_PROTOCOL_PATH,
  DEFAULT_SESSION_FILE,
  BUSY_MESSAGE,
};
