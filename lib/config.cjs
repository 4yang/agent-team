"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PACKAGE_ROOT = path.resolve(__dirname, "..");
const BACKENDS = new Set(["codex", "claude", "http"]);
const ROLES = ["lead", "think", "member", "labor"];

// 展开 ${ENV}、开头的 ~，并把相对路径按配置文件所在目录解析。
function expandPath(value, baseDir) {
  if (typeof value !== "string" || !value.trim()) return null;
  let text = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] || "");
  if (text === "~" || text.startsWith("~/") || text.startsWith("~\\")) text = path.join(os.homedir(), text.slice(1));
  return path.resolve(baseDir, text);
}

// 命令名：带路径分隔符的按路径展开，否则留给 PATH 查找。
function expandCommand(value, baseDir, fallback) {
  const text = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (/[\\/]/.test(text) || text.startsWith("~")) return expandPath(text, baseDir);
  return text;
}

// 配置文件位置：AGENT_TEAM_CONFIG > 包目录 team.config.json > ~/.agent-team/team.config.json。
function configFile() {
  if (process.env.AGENT_TEAM_CONFIG) return path.resolve(process.env.AGENT_TEAM_CONFIG);
  const local = path.join(PACKAGE_ROOT, "team.config.json");
  if (fs.existsSync(local)) return local;
  return path.join(os.homedir(), ".agent-team", "team.config.json");
}

function fail(file, message) {
  throw new Error("agent-team config " + file + ": " + message);
}

function stringList(value, fallback) {
  if (value === undefined || value === null) return fallback.slice();
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  if (Array.isArray(value)) return value.map(String);
  return fallback.slice();
}

// 读取并规范化配置。所有个人路径、模型名、接口地址和密钥来源都只来自这里。
function load(file = configFile()) {
  if (!fs.existsSync(file)) {
    throw new Error("agent-team config not found: " + file + "\nCopy examples/team.config.example.json to team.config.json (or set AGENT_TEAM_CONFIG) and edit it.");
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail(file, "invalid JSON: " + error.message);
  }
  const base = path.dirname(file);

  const workspaceRoots = (Array.isArray(raw.workspace_roots) ? raw.workspace_roots : []).map((item) => expandPath(item, base)).filter(Boolean);
  if (!workspaceRoots.length) fail(file, "workspace_roots must list at least one directory");
  const runtimeRoot = expandPath(raw.runtime_root || "~/.agent-team", base);

  const models = {};
  for (const [id, model] of Object.entries(raw.models || {})) {
    if (!model || typeof model !== "object") fail(file, "model " + id + " must be an object");
    if (!BACKENDS.has(model.backend)) fail(file, "model " + id + " has unknown backend " + model.backend);
    if (typeof model.upstream !== "string" || !model.upstream) fail(file, "model " + id + " needs upstream");
    const entry = Object.assign({ id, label: model.upstream }, model, { id });
    if (entry.api_key_file) entry.api_key_file = expandPath(entry.api_key_file, base);
    models[id] = entry;
  }
  if (!Object.keys(models).length) fail(file, "models is empty");
  const blocked = stringList(raw.blocked_models, []);
  const defaults = Object.assign({}, raw.defaults);
  for (const role of ROLES) {
    if (defaults[role] === undefined) continue;
    if (!models[defaults[role]]) fail(file, "defaults." + role + " points to unknown model " + defaults[role]);
  }
  const fallback = Object.assign({}, raw.fallback);
  for (const [from, to] of Object.entries(fallback)) {
    if (!models[from] || !models[to]) fail(file, "fallback " + from + " -> " + to + " references unknown model");
  }

  const backends = raw.backends || {};
  const codex = Object.assign({
    command: "codex",
    bin_dir: null,
    labor_sandbox: "workspace-write",
    readonly_sandbox: "read-only",
    default_effort: "high",
    extra_args: []
  }, backends.codex);
  codex.command = expandCommand(codex.command, base, "codex");
  codex.bin_dir = codex.bin_dir ? expandPath(codex.bin_dir, base) : null;
  codex.extra_args = stringList(codex.extra_args, []);

  const claude = Object.assign({
    command: "claude",
    args_prefix: [],
    readonly_tools: "Read,Grep,Glob",
    labor_tools: "Read,Grep,Glob,Edit,Write",
    labor_permission_mode: "acceptEdits",
    setting_sources: "user",
    ws_root: path.join(runtimeRoot, "claude-ws")
  }, backends.claude);
  claude.command = expandCommand(claude.command, base, "claude");
  claude.args_prefix = stringList(claude.args_prefix, []);
  claude.ws_root = expandPath(claude.ws_root, base);

  const http = Object.assign({
    base_url: "",
    api_key_env: "AGENT_TEAM_HTTP_API_KEY",
    api_key_file: null,
    api_key_file_entry: null,
    headers: {},
    task_headers: false,
    max_turns: 8
  }, backends.http);
  http.api_key_file = http.api_key_file ? expandPath(http.api_key_file, base) : null;

  // 可选的“命令行执行器”：带 cli_model 的模型改由这个命令行在任务副本里真实执行（读文件、跑命令、改文件）。
  // args 里的 {model} 会替换成该模型的 cli_model；preface 会加在提示词前面。
  const cli = Object.assign({
    command: "",
    args: ["-p", "--model", "{model}", "--output-format", "json"],
    preface: ""
  }, backends.cli);
  cli.command = cli.command ? expandCommand(cli.command, base, "") : "";
  cli.args = stringList(cli.args, []);
  for (const [id, model] of Object.entries(models)) {
    if (model.cli_model !== undefined && (typeof model.cli_model !== "string" || !model.cli_model)) fail(file, "model " + id + " cli_model must be a non-empty string");
  }

  const status = Object.assign({ max_wait_seconds: 600, wait_budget_seconds: 0 }, raw.status);
  status.max_wait_seconds = Math.max(1, Number(status.max_wait_seconds) || 600);
  status.wait_budget_seconds = Math.max(0, Number(status.wait_budget_seconds) || 0);

  const rawRouter = raw.router || {};
  const routerClaude = Object.assign({
    command: claude.command,
    args_prefix: claude.args_prefix,
    allowed_tools: "Read,Grep,Glob,mcp__agent-team",
    permission_mode: "default",
    setting_sources: claude.setting_sources
  }, rawRouter.claude);
  routerClaude.command = expandCommand(routerClaude.command, base, claude.command);
  routerClaude.args_prefix = stringList(routerClaude.args_prefix, []);
  const handoff = Object.assign({ models: [], claude_model: null }, rawRouter.lead_handoff);
  handoff.models = stringList(handoff.models, []);
  for (const [id, entry] of Object.entries(rawRouter.local_models || {})) {
    if (!entry || typeof entry.claude_model !== "string" || !entry.claude_model) fail(file, "router.local_models." + id + " needs claude_model");
  }
  const router = {
    start_with_bridge: rawRouter.start_with_bridge === true,
    // 群主（lead）模型默认由常驻的 Claude Code 进程接待（可用它自带的定时/唤醒推进长任务）；设 false 则每次请求单独起一个进程。
    persistent_lead: rawRouter.persistent_lead === true,
    persistent_require_client_session: rawRouter.persistent_require_client_session !== false,
    host: rawRouter.host || "127.0.0.1",
    port: Number.isInteger(rawRouter.port) ? rawRouter.port : 3090,
    upstream: typeof rawRouter.upstream === "string" ? rawRouter.upstream : "",
    local_models: Object.assign({}, rawRouter.local_models),
    lead_handoff: handoff,
    session_file: expandPath(rawRouter.session_file || path.join(runtimeRoot, "router-sessions.json"), base),
    lead_protocol: expandPath(rawRouter.lead_protocol || path.join(PACKAGE_ROOT, "examples", "lead-protocol.example.md"), base),
    mcp_config: rawRouter.mcp_config ? expandPath(rawRouter.mcp_config, base) : null,
    claude: routerClaude
  };

  const copy = Object.assign({ skip_dirs: [".git", "node_modules"], max_files: 2000, max_bytes: 50 * 1024 * 1024, max_file_bytes: 200000 }, raw.copy);
  copy.skip_dirs = stringList(copy.skip_dirs, [".git", "node_modules"]);

  return {
    file,
    models,
    defaults,
    fallback,
    blocked_models: blocked,
    workspace_roots: workspaceRoots,
    paths: {
      team_root: PACKAGE_ROOT,
      runtime_root: runtimeRoot,
      tasks: path.join(runtimeRoot, "tasks"),
      ledger: path.join(runtimeRoot, "ledger.jsonl")
    },
    backends: { codex, claude, http, cli },
    status,
    copy,
    router
  };
}

let cached = null;

// 进程内共用同一份配置（bridge/runner/router/claude-channel 都从这里取）。
function current() {
  if (!cached) cached = load();
  return cached;
}

module.exports = { load, current, configFile, expandPath, PACKAGE_ROOT, ROLES };
