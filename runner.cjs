"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const store = require("./lib/store.cjs");
const { canonicalPath, isInside, insideAny, sameName } = require("./lib/paths.cjs");
const exec = require("./lib/exec.cjs");

const cfg = store.config;
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-|mkt_|ghp_)[\w-]{12,}|Bearer\s+[\w.-]{12,}|(?:password|access_token|api_key|apiKey|secret|admin_token)["']?\s*[:=]\s*["'][^"']{8,}/i;
const EXCLUDED = new Set(["result.md", "PATHMAP.json"]);

function scrubSecrets(text) {
  let out = String(text == null ? "" : text);
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "***");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{8,}=*/gi, "Bearer ***");
  return out.replace(/\b(token|password|passwd|pwd|secret|api[_-]?key)(["']?\s*[:=]\s*["']?)([^\s'",;]+)/gi, (match, key, sep) => key + sep + "***");
}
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

// 文件哈希（流式）：超过 2 GiB 的文件整体 readFileSync 会抛错，导致整单失败。
function sha(file) {
  return store.fileSha256(file);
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
  const status = store.readJson(path.join(task, "status.json"), {});
  // Reuse the first snapshot on retries; never rehash a possibly changed workdir.
  if (fs.existsSync(path.join(base, "PATHMAP.json")) && Object.prototype.hasOwnProperty.call(status, "original_hashes")) return;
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
  const reserved = (value) => {
    const normalized = String(value).replaceAll("\\", "/");
    return normalized === "result.md" || normalized === "PATHMAP.json" || normalized.split("/")[0] === "ctx";
  };
  for (const file of sources) {
    const original = path.relative(card.workdir, file).replaceAll("\\", "/");
    const plain = /^[\x00-\x7f]*$/.test(original) && !reserved(original);
    const target = plain ? original : "f" + String(counter++).padStart(3, "0") + path.extname(original);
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
  const pathMapText = JSON.stringify(maps, null, 2) + "\n";
  fs.writeFileSync(path.join(ws, "PATHMAP.json"), pathMapText, "utf8");
  fs.writeFileSync(path.join(base, "PATHMAP.json"), pathMapText, "utf8");
  fs.writeFileSync(path.join(task, "PATHMAP.json"), pathMapText, "utf8");
  store.updateStatus(id, { original_hashes: hashes, files: entries });
}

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
  const cliExecutable = Boolean(cfg.models[card.model]?.cli_model) && ["member", "think"].includes(card.role) && Array.isArray(card.write_domain) && card.write_domain.length > 0;
  return [
    "你是 agent-team 的 " + card.role + " 角色。",
    "原工作目录（只读，可查阅）：" + card.workdir,
    "当前任务工作副本：" + ws,
    "目标：" + card.goal,
    "验收：" + card.acceptance,
    "可改文件映射：" + JSON.stringify(map),
    card.output_format
      ? "交付格式：" + (card.output_file || "result.md") + " 必须是合法的 " + card.output_format.toUpperCase() + "（UTF-8）"
        + (card.required_fields?.length ? "，每条记录都要有字段 " + card.required_fields.join("、") : "") + "；派活桥会自动检查，不合格会被打回。"
      : "",
    card.format_feedback ? "上一次交回的结果没通过格式检查：" + card.format_feedback + "。这次务必按交付格式重交。" : "",
    "需要在原工作目录找文件时，只进任务目标里点名的子目录，不要递归扫描整个目录。",
    "参考文件内容：" + context,
    labor
      ? "你是 labor，可在 ws 里实际运行验收命令；必须把运行的命令和真实输出贴进 ws/result.md，再修改允许的文件。"
      : cliExecutable
        ? "你是命令行执行角色，可以在 ws 里读文件、运行命令、修改文件来完成任务；把运行的命令和真实输出、改了哪些文件写进 ws/result.md。"
        : "你是只读角色，禁止修改任何文件，禁止再派子任务。",
    labor || cliExecutable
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
    if (options.statusTaskId && child.pid) store.updateStatus(options.statusTaskId, { worker_pid: child.pid });
    let output = "";
    let errorOutput = "";
    let timedOut = false;
    const CAP = 4 * 1024 * 1024;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const appendError = (text) => {
      errorOutput += text;
      if (errorOutput.length > CAP) errorOutput = errorOutput.slice(-CAP);
    };
    const timer = setTimeout(() => { timedOut = true; killProcessTree(child.pid); }, deadline);
    child.stdout.on("data", (data) => { output += stdoutDecoder.write(data); });
    child.stderr.on("data", (data) => { appendError(stderrDecoder.write(data)); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      output += stdoutDecoder.end();
      appendError(stderrDecoder.end());
      if (timedOut) { reject(Object.assign(new Error("timeout"), { timeout: true })); return; }
      resolve({ code, signal, out: output, err: errorOutput });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input || "");
  });
}

function stageClaudeCopy(id) {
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

// 解析命令行执行器的 JSON 输出（Claude Code 风格的 --output-format json）：取最后一个 type=result 元素。
function parseCliOutput(stdout) {
  let data;
  try { data = JSON.parse(stdout); } catch (error) { fail("cli output is not JSON: " + String(error.message || error)); }
  const list = Array.isArray(data) ? data : [data];
  const last = list.filter((item) => item && item.type === "result").pop();
  if (!last) fail("cli output has no result element");
  if (last.is_error) fail("cli error: " + (typeof last.result === "string" ? last.result : JSON.stringify(last.result)));
  return {
    text: typeof last.result === "string" ? last.result : "",
    cost: last.total_cost_usd,
    cache_read_input_tokens: last.usage?.cache_read_input_tokens,
    cache_creation_input_tokens: last.usage?.cache_creation_input_tokens
  };
}

// 按模型后端调用成员。
async function callBackend(card, id, prompt) {
  const model = cfg.models[card.model];
  const task = store.taskDir(id);
  const ws = path.join(task, "ws");
  const deadline = (Number(card.deadline_min) || 30) * 60000;
  if (!model) fail("unknown model");
  // 配了 cli_model 的模型（lead 角色除外）：不论派成什么角色，都用命令行执行器在任务副本里真实执行；
  // 失败如实报失败，不退回纯对话。
  if (model.cli_model && card.role !== "lead") {
    const cli = cfg.backends.cli;
    if (!cli.command) fail("backends.cli.command not configured (needed by cli_model " + model.cli_model + ")");
    const args = cli.args.map((item) => item.replaceAll("{model}", model.cli_model));
    const preface = cli.preface ? cli.preface + "\n" : "";
    const result = await runProcess(cli.command, args, { cwd: ws, input: preface + prompt, statusTaskId: id }, deadline);
    if (result.code !== 0) fail("cli exit " + result.code + ": " + String(result.err || "").slice(0, 500));
    return parseCliOutput(result.out);
  }
  if (model.backend === "codex") {
    const codex = cfg.backends.codex;
    const executable = codexCommand();
    const output = path.join(task, "last_message.md");
    // labor 默认 workspace-write：只能写任务副本；要完全放开必须在配置里显式写 labor_sandbox=danger-full-access。
    const sandbox = card.role === "labor" ? codex.labor_sandbox : codex.readonly_sandbox;
    const effort = card.effort || model.effort || codex.default_effort || "high";
    const args = ["exec", "-m", model.upstream, "-c", "project_doc_max_bytes=0", "-c", "model_reasoning_effort=\"" + effort + "\"", "-s", sandbox, "-C", ws, "--skip-git-repo-check", "--ephemeral", ...codex.extra_args, "-o", output, "-"];
    const result = await runProcess(executable, args, { cwd: ws, input: prompt, statusTaskId: id }, deadline);
    if (result.code !== 0) fail("codex exit " + result.code + (result.err ? ": " + result.err.trim() : ""));
    return { text: fs.existsSync(output) ? fs.readFileSync(output, "utf8") : result.out };
  }
  if (model.backend === "claude") {
    const claude = cfg.backends.claude;
    const external = stageClaudeCopy(id);
    const args = [...claude.args_prefix, "-p", "--model", model.upstream, "--output-format", "json", "--setting-sources", claude.setting_sources, "--disallowedTools", "Task,Agent", "--system-prompt", "你是 agent-team 的执行成员，只使用任务副本和明确工具完成任务。"];
    if (card.role === "labor") {
      args.push("--permission-mode", claude.labor_permission_mode, "--allowedTools", claude.labor_tools);
    } else {
      args.push("--allowedTools", claude.readonly_tools);
    }
    const result = await runProcess(claude.command, args, { cwd: external, input: prompt, statusTaskId: id }, deadline);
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

// 交付格式检查。返回错误说明，合格返回 null。
const GARBLED = /锟斤拷|\uFFFD|�/g;
function checkOutput(card, id) {
  const writable = card.role === "labor" || (Boolean(cfg.models[card.model]?.cli_model) && ["member", "think"].includes(card.role) && Array.isArray(card.write_domain) && card.write_domain.length > 0);
  if (!writable) return null;
  const ws = path.join(store.taskDir(id), "ws");
  const relative = card.output_file || "result.md";
  const file = path.resolve(ws, relative);
  if (!isInside(file, ws) || file === path.resolve(ws)) return "交付文件路径越界：" + relative;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return "没有交付文件 " + relative;
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!text.trim()) return "交付文件 " + relative + " 是空的";
  const garbled = (text.match(GARBLED) || []).length;
  if (garbled >= 3) return "交付文件有 " + garbled + " 处乱码（编码不是 UTF-8）";
  if (/[\u4e00-\u9fff]/.test(card.goal || "") && /\?{4,}/.test(text) && !/[\u4e00-\u9fff]/.test(text)) return "中文都变成了问号（编码不是 UTF-8）";
  if (card.output_format === "md") return null;
  let records;
  if (card.output_format === "json") {
    try { const data = JSON.parse(text); records = Array.isArray(data) ? data : [data]; }
    catch (error) { return relative + " 不是合法 JSON：" + String(error.message).slice(0, 120); }
  } else {
    records = [];
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    for (let index = 0; index < lines.length; index += 1) {
      try { records.push(JSON.parse(lines[index])); }
      catch { return relative + " 第 " + (index + 1) + " 行不是合法 JSON：" + lines[index].slice(0, 80); }
    }
  }
  for (const field of card.required_fields || []) {
    const missing = records.findIndex((item) => !item || typeof item !== "object" || !(field in item));
    if (missing >= 0) return "第 " + (missing + 1) + " 条记录缺字段 " + field + "（共 " + records.length + " 条）";
  }
  return null;
}

// 打回重做前清空副本，免得上一次的残留文件被当成新结果。
function resetWorkspace(id) {
  const task = store.taskDir(id);
  const ws = path.join(task, "ws");
  const base = path.join(task, "base");
  const contextBackup = path.join(task, ".ctx-reset");
  fs.rmSync(contextBackup, { recursive: true, force: true });
  const oldContext = path.join(ws, "ctx");
  if (fs.existsSync(oldContext)) {
    for (const file of listFiles(oldContext)) {
      const relative = path.relative(oldContext, file);
      const output = path.join(contextBackup, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(file, output);
    }
  }
  fs.rmSync(ws, { recursive: true, force: true });
  fs.mkdirSync(ws, { recursive: true });
  if (fs.existsSync(base)) {
    for (const file of listFiles(base)) {
      const relative = path.relative(base, file);
      const output = path.join(ws, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(file, output);
    }
  }
  if (fs.existsSync(contextBackup)) {
    for (const file of listFiles(contextBackup)) {
      const relative = path.relative(contextBackup, file);
      const output = path.join(ws, "ctx", relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.copyFileSync(file, output);
    }
  }
  fs.rmSync(contextBackup, { recursive: true, force: true });
}

async function waitForDomain(card, id) {
  if (card.role !== "labor") return;
  const { findOverlap } = require("./bridge.cjs");
  const limit = Date.now() + 2 * 60 * 60 * 1000 + 60000;
  let blocker = findOverlap(card, id);
  while (blocker) {
    store.updateStatus(id, { status: "waiting", blocked_by: blocker, runner_pid: process.pid });
    if (Date.now() > limit) fail("write_domain wait timeout: 等了 90 分钟，" + blocker + " 仍占着写域");
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.AGENT_TEAM_WAIT_POLL_MS) || 15000));
    blocker = findOverlap(card, id);
  }
}


// 执行一个任务：先排队等写域，再复制输入、调用后端；格式检查不合格打回一次；主模型失败时按 fallback 换模型重跑一次。
async function execute(id, forced) {
  const task = store.taskDir(id);
  const card = store.readJson(path.join(task, "card.json"), null);
  if (!card) fail("card missing");
  if (forced) card.model = forced;
  const started = Date.now();
  if (!forced) {
    try { await waitForDomain(card, id); }
    catch (error) {
      store.updateStatus(id, { status: "failed", error: String(error.message || error), secs: (Date.now() - started) / 1000 });
      store.appendLedger({ task_id: id, role: card.role, model: card.model, status: "failed", secs: (Date.now() - started) / 1000, changed_files: 0, primary_error: String(error.message || error), error: String(error.message || error) });
      return;
    }
  }
  store.updateStatus(id, { status: "running", model: card.model, backend: cfg.models[card.model]?.backend, runner_pid: process.pid, blocked_by: null });
  try {
    copyInputs(card, id);
  } catch (error) {
    // 复制失败也要落状态，否则任务永远停在 running。
    const safeError = scrubSecrets(String(error.stack || error));
    const safeMessage = scrubSecrets(String(error.message || error));
    fs.appendFileSync(path.join(task, "log.txt"), safeError + "\n", "utf8");
    store.updateStatus(id, { status: "failed", error: "copy inputs: " + safeMessage, secs: (Date.now() - started) / 1000 });
    store.appendLedger({ task_id: id, role: card.role, model: card.model, status: "failed", secs: (Date.now() - started) / 1000, changed_files: 0, primary_error: "copy inputs: " + safeMessage });
    return;
  }
  const prompt = buildPrompt(card, id);
  fs.writeFileSync(path.join(task, "prompt.md"), prompt, "utf8");
  try {
    const returned = await callBackend(card, id, prompt);
    const writable = card.role === "labor" || (cfg.models[card.model]?.cli_model && ["member", "think"].includes(card.role) && Array.isArray(card.write_domain) && card.write_domain.length > 0);
    if (!writable) restoreReadOnly(id);
    const workspaceResult = path.join(task, "ws", "result.md");
    if (!fs.existsSync(workspaceResult)) fs.writeFileSync(workspaceResult, returned.text || "", "utf8");
    fs.copyFileSync(workspaceResult, path.join(task, "result.md"));
    if (card.output_format && writable) {
      const problem = checkOutput(card, id);
      if (problem && !card.format_feedback) {
        const seconds = (Date.now() - started) / 1000;
        store.appendLedger({ task_id: id, role: card.role, model: card.model, backend: cfg.models[card.model]?.backend, status: "format_retry", secs: seconds, changed_files: 0, error: problem });
        fs.appendFileSync(path.join(task, "log.txt"), "format check failed, retry once: " + problem + "\n", "utf8");
        const saved = store.readJson(path.join(task, "card.json"), card);
        store.writeJson(path.join(task, "card.json"), Object.assign(saved, { format_feedback: problem }));
        resetWorkspace(id);
        return execute(id, forced);
      }
      if (problem) fail("output format check failed: " + problem);
    }
    makeDiff(id);
    const changed = changedFiles(id);
    const seconds = (Date.now() - started) / 1000;
    store.updateStatus(id, { status: "done", secs: seconds, tokens: returned.tokens, cost: returned.cost, cache_creation_input_tokens: returned.cache_creation_input_tokens, cache_read_input_tokens: returned.cache_read_input_tokens, changed_files: changed, session_id: returned.session_id });
    store.appendLedger({ task_id: id, role: card.role, model: card.model, backend: cfg.models[card.model]?.backend, status: "done", secs: seconds, tokens: returned.tokens, cost: returned.cost, changed_files: changed.length, primary_error: store.readJson(path.join(task, "status.json"), {}).primary_error || null });
  } catch (error) {
    const fallback = cfg.fallback[card.model];
    if (fallback && !forced && !cfg.models[card.model]?.cli_model && writeDomainBytes(card) < 100000) {
      const primaryError = scrubSecrets(String(error.stack || error));
      store.updateStatus(id, { fallback_from: card.model, primary_error: primaryError });
      store.appendLedger({ task_id: id, role: card.role, model: card.model, backend: cfg.models[card.model]?.backend, status: "failed", secs: (Date.now() - started) / 1000, changed_files: 0, primary_error: primaryError, error: primaryError });
      // 日志追加（不覆盖前面的记录）；回退前把副本恢复到派单时基线，不带着上一个模型改了一半的文件。
      fs.appendFileSync(path.join(task, "log.txt"), primaryError + "\n==== fallback to " + fallback + " ====\n", "utf8");
      resetWorkspace(id);
      return execute(id, fallback);
    }
    const status = error.timeout ? "timeout" : "failed";
    const seconds = (Date.now() - started) / 1000;
    const message = scrubSecrets(String(error.message || error)).slice(0, 500);
    const previous = store.readJson(path.join(task, "status.json"), {}) || {};
    const primaryError = scrubSecrets(previous.primary_error || message);
    fs.appendFileSync(path.join(task, "log.txt"), scrubSecrets(String(error.stack || error)) + "\n", "utf8");
    store.updateStatus(id, { status, error: message, secs: seconds, primary_error: primaryError });
    store.appendLedger({ task_id: id, role: card.role, model: card.model, backend: cfg.models[card.model]?.backend, status, secs: seconds, tokens: null, cost: null, changed_files: 0, primary_error: primaryError, error: message });
  }
}

if (require.main === module) execute(process.argv[2]).catch((error) => { console.error(error.stack); process.exitCode = 1; });

module.exports = { execute, copyInputs, safeAbs, canonicalPath, sha, buildPrompt, latestExe, codexCommand, childEnv, runProcess, killProcessTree, makeDiff, changedFiles, restoreReadOnly, httpCredential, httpEndpoint, runHttpTool, listFiles, checkOutput, waitForDomain, resetWorkspace, parseCliOutput };
