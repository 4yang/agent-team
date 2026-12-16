"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const store = require("./lib/store.cjs");
const { canonicalPath, isInside, insideAny, sameName } = require("./lib/paths.cjs");
const exec = require("./lib/exec.cjs");

const cfg = store.config;
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-|mkt_|ghp_)[\w-]{12,}|Bearer\s+[\w.-]{12,}|(?:password|access_token|api_key|apiKey|secret|admin_token)["']?\s*[:=]\s*["'][^"']{8,}/i;
const EXCLUDED = new Set(["result.md", "PATHMAP.json"]);
const JS_EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);

function fail(message) {
  throw new Error(message);
}

function childEnv() {
  return exec.childEnv(process.env);
}

// 解析为绝对路径并确认落在 root 内。
function safeAbs(file, root) {
  const actual = path.resolve(file);
  if (!isInside(actual, root)) fail("path outside allowed root");
  return actual;
}

// 同上，但允许落在任一根目录内。
function safeAbsAny(file, roots) {
  const actual = path.resolve(file);
  if (!insideAny(actual, roots)) fail("path outside allowed root");
  return actual;
}

function sha(file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// 递归列文件；skipDir 返回 true 的目录整棵跳过（不进入，省掉 node_modules 这类大目录的遍历）。
function listFiles(root, skipDir) {
  if (!fs.existsSync(root)) return [];
  const stat = fs.statSync(root);
  if (stat.isFile()) return [root];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) return skipDir && skipDir(child, entry.name) ? [] : listFiles(child, skipDir);
    return entry.isFile() ? [child] : [];
  });
}

// 只读副本要跳过的目录：配置的 skip_dirs 名字，以及 agent-team 自己的运行目录。
function skipForCopy(directory, name) {
  if (cfg.copy.skip_dirs.some((item) => sameName(item, name))) return true;
  return isInside(directory, cfg.paths.runtime_root);
}

// 把输入复制进任务副本：labor 只复制 write_domain，只读角色复制整个 workdir（有上限）。
function copyInputs(card, id) {
  const task = store.taskDir(id);
  const ws = path.join(task, "ws");
  const base = path.join(task, "base");
  const maps = {};
  const hashes = {};
  const entries = [];
  let counter = 1;
  const sources = [];
  if (card.role === "labor") {
    for (const relative of card.write_domain || []) {
      const source = safeAbs(path.join(card.workdir, relative), card.workdir);
      if (fs.existsSync(source)) sources.push(...listFiles(source));
    }
  } else {
    // 只读角色会把工作目录整份复制进副本：设上限并早失败，免得把整个仓库拷进来后卡死。
    let total = 0;
    for (const file of listFiles(card.workdir, skipForCopy)) {
      const size = fs.statSync(file).size;
      if (size > cfg.copy.max_file_bytes) continue;
      sources.push(file);
      total += size;
      if (sources.length > cfg.copy.max_files || total > cfg.copy.max_bytes) {
        fail("workdir too large for a read-only copy (>" + cfg.copy.max_files + " files or >" + cfg.copy.max_bytes + " bytes); use a smaller workdir and pass files via context_files");
      }
    }
  }
  for (const file of sources) {
    const original = path.relative(card.workdir, file);
    const target = /^[\x00-\x7f]*$/.test(original) ? original : "f" + String(counter++).padStart(3, "0") + path.extname(original);
    for (const directory of [ws, base]) {
      const output = path.join(directory, target);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(file, output);
    }
    maps[target] = original;
    hashes[original] = sha(file);
    entries.push({ path: original, ws_path: target });
  }
  const contextDir = path.join(ws, "ctx");
  fs.mkdirSync(contextDir, { recursive: true });
  for (const sourceFile of card.context_files || []) {
    const source = safeAbsAny(sourceFile, cfg.workspace_roots);
    if (!fs.existsSync(source) || !fs.statSync(source).isFile()) continue;
    const target = "ctx" + String(counter++).padStart(3, "0") + path.extname(source);
    fs.copyFileSync(source, path.join(contextDir, target));
    entries.push({ path: sourceFile, ws_path: path.join("ctx", target) });
  }
  fs.writeFileSync(path.join(ws, "PATHMAP.json"), JSON.stringify(maps, null, 2) + "\n", "utf8");
  store.updateStatus(id, { original_hashes: hashes, files: entries });
}

// 组装给成员的任务提示词。
function buildPrompt(card, id) {
  const ws = path.join(store.taskDir(id), "ws");
  const map = JSON.parse(fs.readFileSync(path.join(ws, "PATHMAP.json"), "utf8"));
  let context = "";
  const status = store.readJson(path.join(store.taskDir(id), "status.json"), {});
  for (const entry of status.files || []) {
    const file = path.join(ws, entry.ws_path);
    if (fs.existsSync(file) && fs.statSync(file).isFile() && fs.statSync(file).size <= cfg.copy.max_file_bytes) {
      context += "\n--- " + entry.path + " ---\n" + fs.readFileSync(file, "utf8");
    }
  }
  const labor = card.role === "labor";
  return [
    "你是 agent-team 的 " + card.role + " 角色。",
    "原工作目录（只读，可查阅）：" + card.workdir,
    "当前任务工作副本：" + ws,
    "目标：" + card.goal,
    "验收：" + card.acceptance,
    "可改文件映射：" + JSON.stringify(map),
    "参考文件内容：" + context,
    labor
      ? "你是 labor，可在 ws 里实际运行验收命令；必须把运行的命令和真实输出贴进 ws/result.md，再修改允许的文件。"
      : "你是只读角色，禁止修改任何文件，禁止再派子任务。",
    labor
      ? "所有结果写入 ws/result.md，最多 30 行；不要编造数据。"
      : "直接在最终回复里给出结论（最多 30 行），不要写文件；不要编造数据。"
  ].join("\n");
}

// 在目录树里找最新的 codex 可执行文件（codex.exe / codex）。
function latestExe(directory) {
  const names = process.platform === "win32" ? ["codex.exe"] : ["codex"];
  const candidates = listFiles(directory).filter((file) => names.some((name) => sameName(path.basename(file), name)));
  return candidates.sort((first, second) => fs.statSync(second).mtimeMs - fs.statSync(first).mtimeMs)[0];
}

// codex 命令：配了 bin_dir 就在里面找最新版本，否则用 command（PATH 或绝对路径）。
function codexCommand() {
  const codex = cfg.backends.codex;
  if (codex.bin_dir) {
    const executable = latestExe(codex.bin_dir);
    if (!executable) fail("codex executable not found");
    return executable;
  }
  return codex.command;
}

function killProcessTree(pid) {
  exec.killProcessTree(pid, true);
}

// 运行子进程，stdin 写入 input，超时杀整棵进程树。
function runProcess(command, args, options, deadline) {
  return new Promise((resolve, reject) => {
    const resolved = exec.resolveSpawn(command, args);
    const child = spawn(resolved.file, resolved.args, Object.assign({
      cwd: options.cwd,
      env: options.env || childEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    }, resolved.options));
    let output = "";
    let errorOutput = "";
    let timedOut = false;
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { errorOutput += data; });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, deadline);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(Object.assign(new Error("timeout"), { timeout: true }));
        return;
      }
      resolve({ code, signal, out: output, err: errorOutput });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input || "");
  });
}

// Claude 在独立目录里跑（默认在 runtime_root 下），避免读到工作区上层的项目说明文件。
function prepareClaudeWorkspace(id) {
  const source = path.join(store.taskDir(id), "ws");
  const target = path.join(cfg.backends.claude.ws_root, id);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  for (const file of listFiles(source)) {
    const relative = path.relative(source, file);
    const output = path.join(target, relative);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(file, output);
  }
  return target;
}

function syncClaudeWorkspace(id, external) {
  const target = path.join(store.taskDir(id), "ws");
  for (const file of listFiles(external)) {
    const relative = path.relative(external, file);
    const output = path.join(target, relative);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(file, output);
  }
}

// HTTP 后端的密钥：先看环境变量，再看密钥文件（纯文本，或 JSON 对象/数组里按条目取）。
function httpCredential(model) {
  const http = cfg.backends.http;
  const envName = model.api_key_env || http.api_key_env;
  if (envName && process.env[envName]) return process.env[envName];
  const file = model.api_key_file || http.api_key_file;
  if (!file || !fs.existsSync(file)) return "";
  const text = fs.readFileSync(file, "utf8").trim();
  const entry = model.api_key_file_entry || http.api_key_file_entry;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const pick = (item) => item && (item.apiKey || item.api_key || item.key) || "";
  if (Array.isArray(parsed)) return pick(entry ? parsed.find((item) => item && item.id === entry) : parsed[0]);
  if (parsed && typeof parsed === "object") return entry ? (typeof parsed[entry] === "string" ? parsed[entry] : pick(parsed[entry])) : pick(parsed);
  return typeof parsed === "string" ? parsed : "";
}

// HTTP 后端的 chat/completions 地址。
function httpEndpoint(model) {
  const baseUrl = String(model.base_url || cfg.backends.http.base_url || "").replace(/\/+$/, "");
  if (!baseUrl) fail("http backend base_url not configured");
  return baseUrl + "/chat/completions";
}

// 给 HTTP 模型用的两个执行工具：read_source 读副本里的文件片段；check_change 做唯一原文替换（仅 labor）。
const HTTP_TOOLS = [
  { type: "function", function: { name: "read_source", description: "读取任务副本中的文件片段（每次最多 120 行）", parameters: { type: "object", properties: { file: { type: "string" }, line: { type: "integer" } }, required: ["file", "line"] } } },
  { type: "function", function: { name: "check_change", description: "把文件中唯一出现的 before 原文替换为 after（仅 labor；JS 文件替换后需能通过语法检查）", parameters: { type: "object", properties: { file: { type: "string" }, before: { type: "string" }, after: { type: "string" } }, required: ["file", "before", "after"] } } }
];

// 执行一次 HTTP 工具调用，返回给模型的文本。
function runHttpTool(call, card, sources, files) {
  let output = "rejected";
  try {
    const args = JSON.parse(call.function.arguments || "{}");
    const file = args.file;
    if (call.function.name === "read_source" && sources.has(file)) {
      const line = Math.max(1, Number(args.line) || 1);
      output = sources.get(file).split(/\r?\n/).slice(line - 1, line + 119).map((item, index) => (line + index) + ": " + item).join("\n").slice(0, 6500);
    } else if (call.function.name === "check_change" && card.role === "labor" && sources.has(file) && String(file).split(/[\\/]/)[0] !== "ctx" && typeof args.before === "string" && args.before && typeof args.after === "string" && args.after !== args.before && !SECRET.test(args.after)) {
      const source = sources.get(file);
      if (source.indexOf(args.before) === source.lastIndexOf(args.before)) {
        const candidate = source.replace(args.before, () => args.after);
        let valid = true;
        if (JS_EXTENSIONS.has(path.extname(file).toLowerCase())) {
          const checked = spawnSync(process.execPath, ["--check", "-"], { input: candidate, encoding: "utf8", windowsHide: true, env: childEnv() });
          valid = checked.status === 0;
        }
        if (valid) {
          sources.set(file, candidate);
          fs.writeFileSync(files.get(file), candidate, "utf8");
          output = "change accepted";
        }
      }
    }
  } catch {}
  return output;
}

// 按模型后端调用成员。
async function callBackend(card, id, prompt) {
  const model = cfg.models[card.model];
  const task = store.taskDir(id);
  const ws = path.join(task, "ws");
  const deadline = (Number(card.deadline_min) || 30) * 60000;
  if (!model) fail("unknown model");
  if (model.backend === "codex") {
    const codex = cfg.backends.codex;
    const executable = codexCommand();
    const output = path.join(task, "last_message.md");
    // labor 默认 workspace-write：只能写任务副本；要完全放开必须在配置里显式写 labor_sandbox=danger-full-access。
    const sandbox = card.role === "labor" ? codex.labor_sandbox : codex.readonly_sandbox;
    const effort = card.effort || model.effort || codex.default_effort || "high";
    const args = ["exec", "-m", model.upstream, "-c", "project_doc_max_bytes=0", "-c", "model_reasoning_effort=\"" + effort + "\"", "-s", sandbox, "-C", ws, "--skip-git-repo-check", "--ephemeral", ...codex.extra_args, "-o", output, "-"];
    const result = await runProcess(executable, args, { cwd: ws, input: prompt }, deadline);
    if (result.code !== 0) fail("codex exit " + result.code + (result.err ? ": " + result.err.trim() : ""));
    return { text: fs.existsSync(output) ? fs.readFileSync(output, "utf8") : result.out };
  }
  if (model.backend === "claude") {
    const claude = cfg.backends.claude;
    const external = prepareClaudeWorkspace(id);
    const args = [...claude.args_prefix, "-p", "--model", model.upstream, "--output-format", "json", "--setting-sources", claude.setting_sources, "--disallowedTools", "Task,Agent", "--system-prompt", "你是 agent-team 的执行成员，只使用任务副本和明确工具完成任务。"];
    if (card.role === "labor") {
      args.push("--permission-mode", claude.labor_permission_mode, "--allowedTools", claude.labor_tools);
    } else {
      args.push("--allowedTools", claude.readonly_tools);
    }
    const result = await runProcess(claude.command, args, { cwd: external, input: prompt }, deadline);
    syncClaudeWorkspace(id, external);
    if (result.code !== 0) fail("claude exit " + result.code + (result.err ? ": " + result.err.trim() : ""));
    const json = JSON.parse(result.out);
    return { text: json.result || "", cost: json.total_cost_usd, session_id: json.session_id, cache_creation_input_tokens: json.usage?.cache_creation_input_tokens, cache_read_input_tokens: json.usage?.cache_read_input_tokens };
  }
  const http = cfg.backends.http;
  const endpoint = httpEndpoint(model);
  const apiKey = httpCredential(model);
  if (!apiKey) fail("http credential unavailable (set " + (model.api_key_env || http.api_key_env) + " or api_key_file)");
  const status = store.readJson(path.join(task, "status.json"), {});
  const files = new Map((status.files || []).map((entry) => [entry.ws_path, path.join(ws, entry.ws_path)]));
  const sources = new Map();
  for (const [name, file] of files) {
    if (fs.existsSync(file) && fs.statSync(file).size <= cfg.copy.max_file_bytes) sources.set(name, fs.readFileSync(file, "utf8"));
  }
  const messages = [
    { role: "system", content: "你是 agent-team 的 " + card.role + "，只使用提供的文件，不编造数据。labor 用 check_change 修改文件，并把做了什么写进最终回复。" },
    { role: "user", content: prompt }
  ];
  const headers = Object.assign({}, http.headers, model.headers, { authorization: "Bearer " + apiKey, "content-type": "application/json" });
  if (http.task_headers) Object.assign(headers, { "x-agent-id": "agent-team", "x-task-id": id, "x-session-id": id, "x-agent-role": card.role });
  let last = "";
  let tokens = null;
  const maxTurns = Number(http.max_turns) > 0 ? Number(http.max_turns) : 8;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const body = { model: model.upstream, stream: false, messages };
    if (sources.size) body.tools = HTTP_TOOLS;
    const response = await fetch(endpoint, { method: "POST", redirect: "error", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(deadline) });
    if (!response.ok) fail("http " + response.status);
    const json = await response.json();
    if (json.usage && Number.isFinite(json.usage.total_tokens)) tokens = json.usage.total_tokens;
    const message = json.choices?.[0]?.message;
    if (!message) fail("http response invalid");
    const calls = message.tool_calls || [];
    if (!calls.length) {
      last = typeof message.content === "string" ? message.content : "";
      break;
    }
    messages.push({ role: "assistant", content: message.content || "", tool_calls: calls });
    for (const call of calls) {
      messages.push({ role: "tool", tool_call_id: call.id, content: runHttpTool(call, card, sources, files) });
    }
  }
  return { text: last, tokens };
}

// 还原只读角色对工作副本的任何改动。
function restoreReadOnly(id) {
  const task = store.taskDir(id);
  const ws = path.join(task, "ws");
  const base = path.join(task, "base");
  for (const file of listFiles(ws)) {
    const relative = path.relative(ws, file);
    if (relative === "result.md" || relative === "PATHMAP.json" || relative.split(path.sep)[0] === "ctx") continue;
    const source = path.join(base, relative);
    if (fs.existsSync(source)) fs.copyFileSync(source, file);
    else fs.rmSync(file, { force: true });
  }
  for (const file of listFiles(base)) {
    const relative = path.relative(base, file);
    const target = path.join(ws, relative);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file, target);
    }
  }
}

// base/ws 下各文件的相对路径 → 哈希，排除内部文件。
function hashFiles(root) {
  const result = new Map();
  for (const file of listFiles(root)) {
    const relative = path.relative(root, file).replaceAll("\\", "/");
    const first = relative.split("/")[0];
    if (EXCLUDED.has(relative) || first === "ctx") continue;
    result.set(relative, sha(file));
  }
  return result;
}

function changedFiles(id) {
  const task = store.taskDir(id);
  const before = hashFiles(path.join(task, "base"));
  const after = hashFiles(path.join(task, "ws"));
  const names = new Set([...before.keys(), ...after.keys()]);
  const changed = [...names].filter((name) => before.get(name) !== after.get(name)).sort();
  const map = store.readJson(path.join(task, "ws", "PATHMAP.json"), {});
  return changed.map((name) => map[name] || name).sort();
}

// 用 git diff --no-index 生成 base→ws 的补丁，去掉内部文件。
function makeDiff(id) {
  const task = store.taskDir(id);
  const result = spawnSync("git", ["diff", "--no-index", "--no-color", "base", "ws"], { cwd: task, encoding: "utf8", windowsHide: true });
  const blocks = (result.stdout || "").split(/(?=^diff --git )/m).filter(Boolean);
  const kept = blocks.filter((block) => {
    const match = block.match(/^diff --git a\/base\/(.+?) b\/ws\/(.+)$/m);
    if (!match) return false;
    const relative = match[2].replaceAll("\\", "/");
    return !EXCLUDED.has(relative) && !relative.split("/").includes("ctx");
  });
  const text = kept.join("");
  fs.writeFileSync(path.join(task, "diff.patch"), text, "utf8");
  return text;
}

// 写回原工作目录总大小（用于决定能否降级到兜底模型）。
function writeDomainBytes(card) {
  return (card.write_domain || []).reduce((total, item) => {
    const file = path.join(card.workdir, item);
    return total + (fs.existsSync(file) ? fs.statSync(file).size : 0);
  }, 0);
}

// 执行一个任务；主模型失败时按 fallback 换模型重跑一次。
async function execute(id, forced) {
  const task = store.taskDir(id);
  const card = store.readJson(path.join(task, "card.json"), null);
  if (!card) fail("card missing");
  if (forced) card.model = forced;
  store.updateStatus(id, { status: "running", model: card.model, backend: cfg.models[card.model]?.backend });
  const started = Date.now();
  try {
    copyInputs(card, id);
  } catch (error) {
    // 复制失败也要落状态，否则任务永远停在 running。
    fs.appendFileSync(path.join(task, "log.txt"), String(error.stack || error) + "\n", "utf8");
    store.updateStatus(id, { status: "failed", error: "copy inputs: " + String(error.message || error), secs: (Date.now() - started) / 1000 });
    store.appendLedger({ task_id: id, role: card.role, model: card.model, status: "failed", secs: (Date.now() - started) / 1000, changed_files: 0, primary_error: "copy inputs: " + String(error.message || error) });
    return;
  }
  const prompt = buildPrompt(card, id);
  fs.writeFileSync(path.join(task, "prompt.md"), prompt, "utf8");
  try {
    const returned = await callBackend(card, id, prompt);
    if (card.role !== "labor") restoreReadOnly(id);
    const workspaceResult = path.join(task, "ws", "result.md");
    if (!fs.existsSync(workspaceResult)) fs.writeFileSync(workspaceResult, returned.text || "", "utf8");
    fs.copyFileSync(workspaceResult, path.join(task, "result.md"));
    makeDiff(id);
    const changed = changedFiles(id);
    const seconds = (Date.now() - started) / 1000;
    store.updateStatus(id, { status: "done", secs: seconds, tokens: returned.tokens, cost: returned.cost, cache_creation_input_tokens: returned.cache_creation_input_tokens, cache_read_input_tokens: returned.cache_read_input_tokens, changed_files: changed, session_id: returned.session_id });
    store.appendLedger({ task_id: id, role: card.role, model: card.model, backend: cfg.models[card.model]?.backend, status: "done", secs: seconds, tokens: returned.tokens, cost: returned.cost, changed_files: changed.length, primary_error: store.readJson(path.join(task, "status.json"), {}).primary_error || null });
  } catch (error) {
    const fallback = cfg.fallback[card.model];
    if (fallback && !forced && writeDomainBytes(card) < 100000) {
      const primaryError = String(error.stack || error);
      store.updateStatus(id, { fallback_from: card.model, primary_error: primaryError });
      fs.writeFileSync(path.join(task, "log.txt"), primaryError + "\n", "utf8");
      return execute(id, fallback);
    }
    const status = error.timeout ? "timeout" : "failed";
    const seconds = (Date.now() - started) / 1000;
    const primaryError = store.readJson(path.join(task, "status.json"), {}).primary_error || null;
    fs.appendFileSync(path.join(task, "log.txt"), String(error.stack || error) + "\n", "utf8");
    store.updateStatus(id, { status, error: String(error.message || error), secs: seconds, primary_error: primaryError });
    store.appendLedger({ task_id: id, role: card.role, model: card.model, backend: cfg.models[card.model]?.backend, status, secs: seconds, tokens: null, cost: null, changed_files: 0, primary_error: primaryError });
  }
}

if (require.main === module) execute(process.argv[2]).catch((error) => { console.error(error.stack); process.exitCode = 1; });

module.exports = { execute, copyInputs, safeAbs, canonicalPath, sha, buildPrompt, latestExe, codexCommand, childEnv, runProcess, killProcessTree, makeDiff, changedFiles, restoreReadOnly, httpCredential, httpEndpoint, runHttpTool, listFiles };
