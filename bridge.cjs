#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const store = require("./lib/store.cjs");
const { isInside, insideAny, overlaps, sameName } = require("./lib/paths.cjs");
const { childEnv } = require("./lib/exec.cjs");
const { version } = require("./package.json");

const cfg = store.config;
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-|mkt_|ghp_)[\w-]{12,}|Bearer\s+[\w.-]{12,}|(?:password|access_token|api_key|apiKey|secret|admin_token)["']?\s*[:=]\s*["'][^"']{8,}/i;
const roles = new Set(["lead", "think", "member", "labor"]);
const versions = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

// 生成 JSON-RPC 参数错误。
function err(message) {
  const error = new Error(message);
  error.rpc = true;
  return error;
}

// 可派模型：配置里有、且不在 blocked_models 里。
function dispatchable(model) {
  return Boolean(cfg.models[model]) && !cfg.blocked_models.includes(model);
}

// 校验任务卡。
function checkCard(args) {
  if (!args || typeof args !== "object") throw err("arguments required");
  for (const key of ["goal", "acceptance", "role", "workdir"]) {
    if (typeof args[key] !== "string" || !args[key].trim()) throw err(key + " required");
  }
  if (!roles.has(args.role)) throw err("invalid role");
  if (!insideAny(args.workdir, cfg.workspace_roots)) throw err("workdir must be inside a configured workspace_roots entry");
  if (args.model && !dispatchable(args.model)) throw err("model unavailable");
  if (!args.model && !args.models && !cfg.defaults[args.role]) throw err("no default model for role " + args.role + "; pass model");
  if (SECRET.test(args.goal) || SECRET.test(args.acceptance)) throw err("secret-like text rejected");
  const requestedModel = args.model || cfg.defaults[args.role];
  const cliWritableCard = Boolean(cfg.models[requestedModel]?.cli_model) && ["member", "think"].includes(args.role);
  if (Object.prototype.hasOwnProperty.call(args, "write_domain") && args.role !== "labor" && !cliWritableCard) {
    throw err("write_domain only for labor or cli_model member/think");
  }
  if (args.role === "labor" && (!Array.isArray(args.write_domain) || !args.write_domain.length)) {
    throw err("labor write_domain required");
  }
  if (args.write_domain && !args.write_domain.every((item) => (
    typeof item === "string" && item && !path.isAbsolute(item) && !item.split(/[\\/]/).includes("..") && !SECRET.test(item)
  ))) {
    throw err("invalid write_domain");
  }
  if (args.write_domain && !args.write_domain.every((item) => isInside(path.resolve(args.workdir, item), args.workdir))) {
    throw err("invalid write_domain");
  }
  if (args.context_files && !Array.isArray(args.context_files)) throw err("context_files must be array");
  for (const file of args.context_files || []) {
    if (typeof file !== "string" || !insideAny(file, cfg.workspace_roots)) throw err("context file outside workspace_roots");
  }
  if (args.output_format !== undefined && !["json", "jsonl", "md"].includes(args.output_format)) throw err("invalid output_format (json/jsonl/md)");
  if (args.output_file !== undefined && (typeof args.output_file !== "string" || !args.output_file || path.isAbsolute(args.output_file) || args.output_file.split(/[\\/]/).includes(".."))) {
    throw err("invalid output_file (relative path inside the task copy)");
  }
  if (args.required_fields !== undefined && (!Array.isArray(args.required_fields) || !args.required_fields.every((item) => typeof item === "string" && item))) {
    throw err("required_fields must be an array of field names");
  }
  if (args.effort !== undefined && !["low", "medium", "high", "xhigh"].includes(args.effort)) throw err("invalid effort");
  if (args.deadline_min !== undefined && (!Number.isFinite(args.deadline_min) || args.deadline_min <= 0)) {
    throw err("invalid deadline_min");
  }
  if (args.models !== undefined) {
    if (args.role !== "member" && args.role !== "think") throw err("models only for member or think");
    if (!Array.isArray(args.models) || args.models.length < 2 || args.models.length > 4) {
      throw err("models must contain 2 to 4 model ids");
    }
    if (new Set(args.models).size !== args.models.length) throw err("models must be unique");
    for (const model of args.models) {
      if (!dispatchable(model)) throw err("model unavailable: " + model);
    }
  }
}

// 任务占用的写入范围（绝对路径）。
function occupied(card) {
  return (card.write_domain || []).map((item) => path.resolve(card.workdir, item));
}

// done 超过 2 小时仍没人 apply/review 的单不再占写域：之后真要 apply，apply 自带的原文件哈希校验会拦下冲突。
const DONE_HOLD_MS = 2 * 60 * 60 * 1000;

// 只读 card/status，不读 result/diff，供频繁轮询。
function lightTask(id) {
  const directory = store.taskDir(id);
  return { id, card: store.readJson(path.join(directory, "card.json"), null), status: store.readJson(path.join(directory, "status.json"), null) };
}

// 存活检查：status 为 queued/running/waiting 但 runner 进程已不在 -> 落成 interrupted。
function reapIfDead(id, current, dir) {
  if (!current || !["queued", "running", "waiting"].includes(current.status)) return current;
  const pid = Number(current.runner_pid);
  const hasPid = Number.isInteger(pid) && pid > 0;
  let alive = null;
  if (hasPid) {
    try { process.kill(pid, 0); alive = true; }
    catch (error) { alive = error && error.code === "EPERM"; }
  }
  const updated = Date.parse(current.updated_at || "");
  const stale = Number.isFinite(updated) && Date.now() - updated > 30000;
  const logFile = path.join(dir, "log.txt");
  const emptyLog = !fs.existsSync(logFile) || fs.statSync(logFile).size === 0;
  const oldWithoutPid = !hasPid && Number.isFinite(updated) && Date.now() - updated > 30 * 60000 && emptyLog;
  if ((hasPid && alive === false && stale) || oldWithoutPid) {
    try {
      return store.updateStatus(id, { status: "interrupted", reason: "runner process is gone (possibly killed)" });
    } catch {
      return Object.assign({}, current, { status: "interrupted", reason: "status.json unreadable; runner process is gone (possibly killed)" });
    }
  }
  return current;
}

// 这个任务现在还占着写域吗（排队/运行/等待，或刚完成不久）。
function holdsDomain(task) {
  if (task.status) {
    try { task.status = reapIfDead(task.id, task.status, store.taskDir(task.id)); }
    catch { task.status = null; }
  }
  const current = task.status?.status;
  if (["queued", "running", "waiting"].includes(current)) return true;
  if (current !== "done") return false;
  const updated = Date.parse(task.status.updated_at || "");
  return !Number.isFinite(updated) || Date.now() - updated < DONE_HOLD_MS;
}

function createdBefore(first, second) {
  const a = String(first.card?.created_at || ""), b = String(second.card?.created_at || "");
  return a < b || (a === b && first.id < second.id);
}

// 返回第一个与 card 写域重叠且仍占位的任务 id；selfId 给出时只看比它早建的任务（排队用，避免互等）。
function findOverlap(card, selfId) {
  if (card.role !== "labor") return null;
  const self = selfId ? lightTask(selfId) : null;
  const mine = occupied(card);
  for (const id of store.listTaskIds()) {
    if (id === selfId) continue;
    const task = lightTask(id);
    if (!task.card || !task.status || !holdsDomain(task)) continue;
    if (self && !createdBefore(task, self)) continue;
    for (const first of mine) {
      for (const second of occupied(task.card)) {
        if (overlaps(first, second)) return id;
      }
    }
  }
  return null;
}

// 兼容旧调用：有重叠就抛错。
function checkOverlap(card) {
  const id = findOverlap(card);
  if (id) throw err("write_domain overlaps task " + id);
}

// 收单预检：workdir 太大、输入装不进模型时，收单就拒，不等派出去才失败。
function listBounded(root, onFile) {
  if (!fs.existsSync(root)) return;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let stat;
    try { stat = fs.statSync(current); } catch { continue; }
    if (stat.isFile()) { if (onFile(current, stat.size) === false) return; continue; }
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory() && (cfg.copy.skip_dirs.some((item) => sameName(item, entry.name)) || isInside(child, cfg.paths.runtime_root))) continue;
      stack.push(child);
    }
  }
}

const PROMPT_LIMIT = 900000; // 模型单次输入上限约 100 万字符，留余量
function precheckInputs(card) {
  if (card.role !== "labor") {
    let count = 0, total = 0, tooLarge = false;
    listBounded(path.resolve(card.workdir), (file, size) => {
      if (size > cfg.copy.max_file_bytes) return true;
      count += 1; total += size;
      if (count > cfg.copy.max_files || total > cfg.copy.max_bytes) { tooLarge = true; return false; }
      return true;
    });
    if (tooLarge) throw err("workdir too large for a read-only copy (>" + cfg.copy.max_files + " files or >" + cfg.copy.max_bytes + " bytes): use a smaller workdir and pass the files you need via context_files");
    return;
  }
  let total = 0, over = false;
  const add = (file, size) => {
    if (size <= cfg.copy.max_file_bytes) total += size;
    if (total > PROMPT_LIMIT) { over = true; return false; }
    return true;
  };
  for (const relative of card.write_domain || []) {
    if (over) break;
    listBounded(path.resolve(card.workdir, relative), add);
  }
  for (const file of card.context_files || []) {
    if (over) break;
    listBounded(path.resolve(file), add);
  }
  if (over) throw err("inputs too large: text in write_domain/context_files exceeds ~900k characters; move images and big directories out of write_domain and write into an empty output directory");
}

// 熔断：同一模型最近 3 单都失败/超时、且最近一单在 2 小时内，暂停派给它。传 allow_paused_model: true 可强派（确认已修好时）。
function modelPaused(model) {
  let text = "";
  try {
    const stat = fs.statSync(store.LEDGER);
    const fd = fs.openSync(store.LEDGER, "r");
    const length = Math.min(stat.size, 2 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, stat.size - length);
    fs.closeSync(fd);
    text = buffer.toString("utf8");
  } catch { return null; }
  const runs = text.split(/\r?\n/).map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((item) => item && item.model === model && item.role && ["done", "failed", "timeout"].includes(item.status))
    // 不是模型本身的错（收单/排队/复制失败）不计入熔断
    .filter((item) => !/copy inputs|write_domain wait|workdir too large/.test(String(item.primary_error || item.error || "")));
  const last = runs.slice(-3);
  if (last.length < 3 || !last.every((item) => item.status !== "done")) return null;
  const latest = Date.parse(last[2].at || "");
  if (!Number.isFinite(latest) || Date.now() - latest > 2 * 60 * 60 * 1000) return null;
  return last.map((item) => item.at + " " + item.status + (item.error ? " " + String(item.error).slice(0, 60) : "")).join("; ");
}

// 收单提醒（不拦）：验收写得太短、labor 没声明输出格式时提示派单方。
function intakeWarnings(card) {
  const warnings = [];
  if (String(card.acceptance || "").trim().length < 12) warnings.push("acceptance is very short: say what counts as done and how to verify it");
  if (card.role === "labor" && !card.output_format) warnings.push("no output_format declared: declare one and the bridge will check the deliverable and send it back once if it fails");
  return warnings;
}

// 建任务并在后台拉起 runner。
function createTask(args, groupId) {
  const card = Object.assign({}, args, {
    model: args.model || cfg.defaults[args.role],
    mode: args.mode || "read"
  });
  if (groupId) card.group_id = groupId;
  if (!args.allow_paused_model) {
    const paused = modelPaused(card.model);
    if (paused) throw err("model " + card.model + " failed its last 3 tasks (" + paused + ") and is paused: pick another model, or pass allow_paused_model: true once it is fixed");
  }
  precheckInputs(card);
  const creation = store.withFileLock(path.join(cfg.paths.runtime_root, "dispatch.lock"), () => {
    const blocker = findOverlap(card);
    const id = store.createTask(card);
    if (blocker) store.updateStatus(id, { status: "waiting", blocked_by: blocker });
    return { id, blocker };
  });
  const { id, blocker } = creation;
  const reply = { task_id: id, model: card.model, backend: cfg.models[card.model].backend };
  if (blocker) reply.waiting_for = blocker;
  const warnings = intakeWarnings(card);
  if (warnings.length) reply.warnings = warnings;
  // 测试用：AGENT_TEAM_NO_RUN=1 只建任务不起 runner，免得每跑一次测试就真调一遍模型。
  if (process.env.AGENT_TEAM_NO_RUN === "1") return reply;
  const runner = path.join(cfg.paths.team_root, "runner.cjs");
  const env = childEnv(process.env, { AGENT_TEAM_CONFIG: cfg.file });
  let child;
  if (process.platform === "win32") {
    // 通过立即退出的 cmd 启动 runner：cmd 不能 detached（会每单弹一个终端窗口），而 taskkill /T 沿调用者树也找不到它。
    child = spawn("cmd.exe", ["/d", "/s", "/c", "start", "\"\"", "/b", process.execPath, runner, id], { detached: false, stdio: "ignore", windowsHide: true, env });
  } else {
    child = spawn(process.execPath, [runner, id], { detached: true, stdio: "ignore", windowsHide: true, env });
  }
  child.unref();
  return reply;
}

// team_dispatch。
function dispatch(args) {
  checkCard(args);
  if (args.models) {
    const groupId = "g-" + Date.now().toString(36) + "-" + crypto.randomBytes(3).toString("hex");
    const tasks = args.models.map((model) => createTask(Object.assign({}, args, { model, models: undefined }), groupId));
    return { group_id: groupId, task_ids: tasks.map((item) => item.task_id), tasks };
  }
  return createTask(args);
}

// 等待预算：单次最多等 status.max_wait_seconds；wait_budget_seconds > 0 时，bridge 进程在 30 分钟窗口内累计等满就不再阻塞，
// 并附 hint 让调用方先回复进度——规则写在提示词里模型不一定照做，所以由代码卡死。
const waitHistory = [];

// team_status：可等待任务或整组结束。
async function status(args) {
  const settings = cfg.status;
  const wait = Math.min(settings.max_wait_seconds, Math.max(0, Number(args?.wait_seconds) || 0));
  const budget = Math.max(0, Number(process.env.AGENT_TEAM_WAIT_BUDGET_SECONDS ?? settings.wait_budget_seconds) || 0);
  const windowMs = 30 * 60 * 1000;
  for (let i = waitHistory.length - 1; i >= 0; i -= 1) if (Date.now() - waitHistory[i].at >= windowMs) waitHistory.splice(i, 1);
  const waitedBefore = waitHistory.reduce((sum, item) => sum + item.seconds, 0);
  const exhausted = budget > 0 && wait > 0 && waitedBefore >= budget;
  const remainingBudget = budget > 0 ? Math.max(0, budget - waitedBefore) : wait;
  const effectiveWait = exhausted ? 0 : Math.min(wait, remainingBudget);
  const end = Date.now() + effectiveWait * 1000;
  const started = Date.now();
  const active = (task) => ["queued", "running", "waiting"].includes(task.status?.status);
  const finish = (value, stillRunning) => {
    const seconds = Math.max(0, (Date.now() - started) / 1000);
    if (effectiveWait > 0 && seconds > 0) waitHistory.push({ at: Date.now(), seconds });
    const total = waitHistory.reduce((sum, item) => sum + item.seconds, 0);
    if (budget > 0 && stillRunning && wait > 0 && (exhausted || total >= budget)) {
      value.hint = "waited " + Math.round(total) + "s in total this window and the task is still running: report progress to the user now and end this turn; check again when asked";
    }
    return value;
  };
  if (args?.group_id) {
    let tasks;
    do {
      tasks = store.listTaskIds()
        .map((id) => store.readTask(id))
        .filter((task) => task.card?.group_id === args.group_id);
      tasks.forEach((task) => { task.status = reapIfDead(task.id, task.status || {}, task.dir); });
      if (!effectiveWait || Date.now() >= end || tasks.every((task) => !active(task))) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < end);
    return finish({
      group_id: args.group_id,
      tasks: tasks.map((task) => ({
        task_id: task.id,
        status: task.status,
        result: task.result.slice(0, 2000)
      }))
    }, tasks.some(active));
  }
  if (args?.task_id) {
    let task;
    do {
      task = store.readTask(args.task_id);
      task.status = reapIfDead(task.id, task.status || {}, task.dir);
      if (!task.status || !active(task) || Date.now() >= end) break;
      if (effectiveWait) await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < end);
    return finish(task.status, active(task));
  }
  return store.listTaskIds().slice(0, 20).map((id) => {
    const task = store.readTask(id);
    return task.status ? reapIfDead(task.id, task.status, task.dir) : task.status;
  });
}

// team_result。
function result(args) {
  const task = store.readTask(args.task_id);
  if (!task.card) throw err("task not found");
  let diff = task.diff || "";
  if (diff.length > 40960) diff = diff.slice(0, 40960) + "\n[diff truncated]";
  return {
    task_id: args.task_id,
    status: task.status,
    result: task.result,
    diff,
    changed_files: task.status.changed_files || []
  };
}

// 文件哈希（流式，大文件不会因为超出单次读取上限而失败）。
function fileHash(file) {
  try {
    return store.fileSha256(file);
  } catch {
    return null;
  }
}

// team_apply：校验原文件未被改动、改动都在 write_domain 内，再整体写回；中途失败全部回滚。
function apply(args) {
  const task = store.readTask(args.task_id);
  if (!task.card) throw err("task not found");
  if (task.status.status !== "done") throw err("only done task can apply");
  const taskDirectory = store.taskDir(args.task_id);
  const workdir = path.resolve(task.card.workdir);
  const wsRoot = path.join(taskDirectory, "ws");
  const baseRoot = path.join(taskDirectory, "base");
  const originalHashes = {};
  for (const [relative, hash] of Object.entries(task.status.original_hashes || {})) {
    originalHashes[String(relative).replaceAll("\\", "/")] = hash;
  }
  const bad = [];
  for (const [relative, hash] of Object.entries(originalHashes)) {
    if (fileHash(path.join(workdir, relative)) !== hash) bad.push(relative);
  }
  if (bad.length) return { task_id: args.task_id, applied: false, conflicts: bad };

  const cliWritable = ["member", "think"].includes(task.card.role)
    && Boolean(cfg.models[task.card.model]?.cli_model)
    && Array.isArray(task.card.write_domain) && task.card.write_domain.length > 0;
  const pathMapFile = path.join(wsRoot, "PATHMAP.json");
  const authoritativeMapFile = path.join(taskDirectory, "PATHMAP.json");
  if (cliWritable && (!fs.existsSync(authoritativeMapFile) || !fs.existsSync(pathMapFile)
      || store.fileSha256(authoritativeMapFile) !== store.fileSha256(pathMapFile))) {
    return { task_id: args.task_id, applied: false, error: "PATHMAP.json was modified" };
  }
  const pathMap = store.readJson(authoritativeMapFile, null) || store.readJson(pathMapFile, {}) || {};
  const reverse = new Map();
  for (const [wsPath, original] of Object.entries(pathMap)) {
    const normalizedWs = String(wsPath).replaceAll("\\", "/");
    if (!normalizedWs || normalizedWs === "result.md" || normalizedWs === "PATHMAP.json" || normalizedWs.split("/")[0] === "ctx") continue;
    reverse.set(String(original).replaceAll("\\", "/"), normalizedWs);
  }
  // cli_model member/think tasks are writable only when write_domain is declared.
  const domains = (task.card.write_domain || []).map((item) => path.resolve(workdir, item));
  const changed = Array.isArray(task.status.changed_files) ? task.status.changed_files : [];
  const outside = [];
  const plans = [];
  for (const item of changed) {
    const relative = String(item).replaceAll("\\", "/");
    if (!relative || path.isAbsolute(relative) || relative.split("/").includes("..")) {
      outside.push(relative);
      continue;
    }
    const target = path.resolve(workdir, relative);
    const allowed = isInside(target, workdir) && (cliWritable
      ? reverse.has(relative) && domains.some((domain) => isInside(target, domain))
      : domains.some((domain) => isInside(target, domain)));
    if (!allowed) {
      outside.push(relative);
      continue;
    }
    const wsRelative = reverse.get(relative) || relative;
    const source = path.resolve(wsRoot, wsRelative);
    if (!isInside(source, wsRoot) || wsRelative === "result.md" || wsRelative === "PATHMAP.json" || wsRelative.split("/")[0] === "ctx") {
      outside.push(relative);
      continue;
    }
    if (cliWritable) {
      const sourceHash = store.fileSha256(source);
      const baseHash = store.fileSha256(path.resolve(baseRoot, wsRelative));
      if (sourceHash !== null && sourceHash === baseHash) {
        outside.push(relative);
        continue;
      }
    }
    const exists = fs.existsSync(source) && fs.statSync(source).isFile();
    plans.push({ relative, target, source, action: exists ? "write" : "delete" });
  }
  if (outside.length) return { task_id: args.task_id, applied: false, outside };

  const backupRoot = path.join(taskDirectory, "apply-backup");
  fs.rmSync(backupRoot, { recursive: true, force: true });
  const backups = new Map();
  for (const plan of plans) {
    if (fs.existsSync(plan.target)) {
      const backup = path.join(backupRoot, plan.relative);
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.copyFileSync(plan.target, backup);
      backups.set(plan.relative, backup);
    }
  }
  const processed = [];
  const rollback = () => {
    for (const done of processed.slice().reverse()) {
      try {
        const backup = backups.get(done.relative);
        if (backup) {
          try { fs.chmodSync(done.target, 0o666); } catch {}
          fs.mkdirSync(path.dirname(done.target), { recursive: true });
          fs.copyFileSync(backup, done.target);
        } else {
          fs.rmSync(done.target, { force: true });
        }
      } catch {}
    }
  };
  try {
    for (const plan of plans) {
      const expected = originalHashes[plan.relative];
      const current = fileHash(plan.target);
      if (expected === undefined) {
        if (current !== null) throw new Error("target appeared before apply: " + plan.relative);
      } else if (current !== expected) {
        throw new Error("hash changed before copy: " + plan.relative);
      }
      if (plan.action === "write") {
        fs.mkdirSync(path.dirname(plan.target), { recursive: true });
        fs.copyFileSync(plan.source, plan.target);
      } else {
        fs.rmSync(plan.target, { force: true });
      }
      processed.push(plan);
    }
  } catch (error) {
    rollback();
    return { task_id: args.task_id, applied: false, error: String(error.message || error), rolled_back: true };
  }
  const files = plans.map((plan) => plan.relative);
  store.updateStatus(args.task_id, { status: "applied", applied_files: files });
  store.appendLedger({ task_id: args.task_id, action: "apply", status: "applied", changed_files: files.length });
  return { task_id: args.task_id, applied: true, changed_files: files.length, applied_files: files };
}

// team_review：记录验收结论。
function review(args) {
  if (!["pass", "rework", "fail"].includes(args.verdict)) throw err("invalid verdict");
  const task = store.readTask(args.task_id);
  if (!task.card) throw err("task not found");
  store.appendLedger({ task_id: args.task_id, action: "review", verdict: args.verdict, note: String(args.note || args.notes || "") });
  // 判 fail 的交付不会再合入：标成 rejected，释放它占着的 write_domain，否则这些文件永远派不出新单。
  if (args.verdict === "fail" && task.status && task.status.status === "done") store.updateStatus(args.task_id, { status: "rejected" });
  return { task_id: args.task_id, verdict: args.verdict };
}

// team_models：只暴露模型元数据，不含密钥。
function models() {
  const visible = {};
  for (const [id, model] of Object.entries(cfg.models)) {
    if (cfg.blocked_models.includes(id)) continue;
    visible[id] = { id, label: model.label, backend: model.backend, upstream: model.upstream, can_tools: model.can_tools, default_roles: model.default_roles, notes: model.notes };
  }
  return { models: visible, defaults: cfg.defaults, fallback: cfg.fallback, workspace_roots: cfg.workspace_roots };
}

const toolDefs = [
  ["team_dispatch", "Dispatch a task card. member/think cards may fan out to 2-4 models via `models`. Write-domain conflicts queue instead of failing; inputs are pre-checked."],
  ["team_status", "Show task or group status (queued/running/waiting/done/failed/interrupted); can wait for completion."],
  ["team_result", "Read a task's result text and diff."],
  ["team_apply", "After review, copy a labor task's changes back into its workdir."],
  ["team_review", "Record the final review verdict (pass/rework/fail)."],
  ["team_models", "List dispatchable models and the default model per role. Models with cli_model run as agentic CLI executors."]
];

// 各工具的参数表：MCP 客户端按它组织参数，空表会让模型传不进任何字段。
const modelIds = Object.keys(cfg.models).filter((id) => !cfg.blocked_models.includes(id));
const str = (description) => ({ type: "string", description });
const taskId = { task_id: str("task id returned by team_dispatch") };
const schemas = {
  team_dispatch: {
    type: "object",
    properties: {
      goal: str("What to do. The card must carry all the context the member needs."),
      acceptance: str("Acceptance criteria: what counts as done and which command/evidence verifies it."),
      role: { type: "string", enum: ["lead", "think", "member", "labor"], description: "labor edits files in a copy; think/member are read-only and reply with an opinion (unless the model has cli_model: then it works in the copy and may change files); lead coordinates" },
      workdir: str("Working directory; must be inside one of the configured workspace_roots"),
      model: { type: "string", enum: modelIds, description: "Omit to use the role default; see team_models" },
      models: { type: "array", items: { type: "string", enum: modelIds }, minItems: 2, maxItems: 4, description: "member/think only: send one card to 2-4 models" },
      write_domain: { type: "array", items: { type: "string" }, minItems: 1, description: "labor only and required: paths relative to workdir that may change, e.g. [\"calc.js\"]" },
      context_files: { type: "array", items: { type: "string" }, description: "Absolute paths (inside workspace_roots) to copy into the task as read-only context" },
      deadline_min: { type: "number", description: "Timeout in minutes (default 30)" },
      effort: { type: "string", enum: ["low", "medium", "high", "xhigh"], description: "Reasoning effort for codex members; low/medium is much faster for small edits" },
      mode: { type: "string", description: "Free-form mode tag, default read" },
      output_format: { type: "string", enum: ["json", "jsonl", "md"], description: "Deliverable format. When declared the bridge checks it (parses, required fields, mojibake) and sends it back once for a redo if it fails" },
      output_file: str("Deliverable file relative to the task copy, default result.md"),
      required_fields: { type: "array", items: { type: "string" }, description: "Fields every json/jsonl record must have" },
      allow_paused_model: { type: "boolean", description: "Dispatch to a model that was paused after 3 consecutive failures (only once it is known to be fixed)" }
    },
    required: ["goal", "acceptance", "role", "workdir"]
  },
  team_status: {
    type: "object",
    properties: { ...taskId, group_id: str("group id of a fan-out dispatch"), wait_seconds: { type: "number", description: "Max seconds to wait, capped by status.max_wait_seconds (default 600)" } }
  },
  team_result: { type: "object", properties: taskId, required: ["task_id"] },
  team_apply: { type: "object", properties: taskId, required: ["task_id"] },
  team_review: {
    type: "object",
    properties: { ...taskId, verdict: { type: "string", enum: ["pass", "rework", "fail"] }, note: str("Review notes and open issues") },
    required: ["task_id", "verdict"]
  },
  team_models: { type: "object", properties: {} }
};

function toolsList() {
  return { tools: toolDefs.map(([name, description]) => ({ name, description, inputSchema: schemas[name] })) };
}

async function call(name, args) {
  if (name === "team_dispatch") return dispatch(args);
  if (name === "team_status") return status(args || {});
  if (name === "team_result") return result(args);
  if (name === "team_apply") return apply(args);
  if (name === "team_review") return review(args);
  if (name === "team_models") return models();
  throw err("unknown tool");
}

function send(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

// 处理一行 JSON-RPC。
async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const id = request.id;
  try {
    if (request.method === "initialize") {
      if (request.params?.protocolVersion && !versions.has(request.params.protocolVersion)) throw err("unsupported protocol version");
      send({ jsonrpc: "2.0", id, result: { protocolVersion: request.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "agent-team", version } } });
      return;
    }
    if (request.method === "notifications/initialized") return;
    if (request.method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: toolsList() });
      return;
    }
    if (request.method === "tools/call") {
      const value = await call(request.params?.name, request.params?.arguments || {});
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value } });
      return;
    }
    throw err("method not found");
  } catch (error) {
    send({ jsonrpc: "2.0", id, error: { code: error.rpc ? -32602 : -32000, message: String(error.message || error) } });
  }
}

let buffer = "";

// 路由端口没人监听时，另起一个脱离 bridge 的路由进程；端口已有人就不动。
// 路由不跑在 bridge 进程里：宿主重启 MCP 时，路由和它正在服务的对话不会跟着停。
let routerSpawnStarted = false;
function ensureRouterProcess() {
  if (routerSpawnStarted) return;
  const net = require("node:net");
  const socket = net.connect({ host: cfg.router.host, port: cfg.router.port });
  socket.setTimeout(1500);
  let settled = false;
  const spawnRouter = () => {
    if (settled) return;
    settled = true;
    routerSpawnStarted = true;
    socket.removeAllListeners();
    socket.destroy();
    try {
      const child = spawn(process.execPath, [path.join(__dirname, "router.cjs")], {
        cwd: __dirname, detached: true, stdio: "ignore", windowsHide: true, env: childEnv(process.env, { AGENT_TEAM_CONFIG: cfg.file })
      });
      child.on("error", (error) => console.error("agent-team router failed to start:", error && error.message));
      child.unref();
    } catch (error) {
      console.error("agent-team router failed to start:", error && error.message);
    }
  };
  socket.once("connect", () => { settled = true; socket.destroy(); });
  socket.once("timeout", spawnRouter);
  socket.once("error", spawnRouter);
}

if (require.main === module) {
  // 路由是可选组件：只有配置里显式 router.start_with_bridge=true 才顺带拉起；失败只记 stderr，不影响 MCP。
  if (cfg.router.start_with_bridge && process.env.AGENT_TEAM_NO_ROUTER !== "1") ensureRouterProcess();
  process.stdin.setEncoding("utf8");
  // 宿主关掉 MCP 时 stdin 结束，bridge 显式退出（路由是独立进程，不受影响）。
  process.stdin.on("end", () => setTimeout(() => process.exit(0), 200));
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) handle(line).catch((error) => send({ jsonrpc: "2.0", id: null, error: { code: -32000, message: String(error.message || error) } }));
    }
  });
}

module.exports = { dispatch, status, result, apply, review, models, checkCard, checkOverlap, findOverlap, holdsDomain, reapIfDead, precheckInputs, modelPaused, intakeWarnings, DONE_HOLD_MS, handle };
