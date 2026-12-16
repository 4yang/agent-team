#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const store = require("./lib/store.cjs");
const { isInside, insideAny, overlaps } = require("./lib/paths.cjs");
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
  if (Object.prototype.hasOwnProperty.call(args, "write_domain") && args.role !== "labor") {
    throw err("write_domain only for labor");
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

// 劳力任务的 write_domain 不能和排队/运行/待合入的任务重叠。
function checkOverlap(card) {
  if (card.role !== "labor") return;
  for (const id of store.listTaskIds()) {
    const task = store.readTask(id);
    if (!task.card || !task.status || !["queued", "running", "done"].includes(task.status.status)) continue;
    for (const first of occupied(card)) {
      for (const second of occupied(task.card)) {
        if (overlaps(first, second)) throw err("write_domain overlaps task " + id);
      }
    }
  }
}

// 建任务并在后台拉起 runner。
function createTask(args, groupId) {
  const card = Object.assign({}, args, {
    model: args.model || cfg.defaults[args.role],
    mode: args.mode || "read"
  });
  if (groupId) card.group_id = groupId;
  checkOverlap(card);
  const id = store.createTask(card);
  // 测试用：AGENT_TEAM_NO_RUN=1 只建任务不起 runner，免得每跑一次测试就真调一遍模型。
  if (process.env.AGENT_TEAM_NO_RUN === "1") return { task_id: id, model: card.model, backend: cfg.models[card.model].backend };
  const child = spawn(process.execPath, [path.join(cfg.paths.team_root, "runner.cjs"), id], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: childEnv(process.env, { AGENT_TEAM_CONFIG: cfg.file })
  });
  child.unref();
  return { task_id: id, model: card.model, backend: cfg.models[card.model].backend };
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

// team_status：可等待任务或整组结束。
async function status(args) {
  const wait = Math.min(600, Math.max(0, Number(args?.wait_seconds) || 0));
  const end = Date.now() + wait * 1000;
  if (args?.group_id) {
    let tasks;
    do {
      tasks = store.listTaskIds()
        .map((id) => store.readTask(id))
        .filter((task) => task.card?.group_id === args.group_id);
      if (!wait || Date.now() >= end || tasks.every((task) => !["queued", "running"].includes(task.status?.status))) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < end);
    return {
      group_id: args.group_id,
      tasks: tasks.map((task) => ({
        task_id: task.id,
        status: task.status,
        result: task.result.slice(0, 2000)
      }))
    };
  }
  if (args?.task_id) {
    let task;
    do {
      task = store.readTask(args.task_id);
      if (!task.status || !["queued", "running"].includes(task.status.status) || Date.now() >= end) break;
      if (wait) await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < end);
    return task.status;
  }
  return store.listTaskIds().slice(0, 20).map((id) => store.readTask(id).status);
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

function fileHash(file) {
  try {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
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
  const originalHashes = {};
  for (const [relative, hash] of Object.entries(task.status.original_hashes || {})) {
    originalHashes[String(relative).replaceAll("\\", "/")] = hash;
  }
  const bad = [];
  for (const [relative, hash] of Object.entries(originalHashes)) {
    if (fileHash(path.join(workdir, relative)) !== hash) bad.push(relative);
  }
  if (bad.length) return { task_id: args.task_id, applied: false, conflicts: bad };

  const pathMap = store.readJson(path.join(wsRoot, "PATHMAP.json"), {}) || {};
  const reverse = new Map();
  for (const [wsPath, original] of Object.entries(pathMap)) {
    reverse.set(String(original).replaceAll("\\", "/"), String(wsPath));
  }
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
    const allowed = isInside(target, workdir) && domains.some((domain) => isInside(target, domain));
    if (!allowed) {
      outside.push(relative);
      continue;
    }
    const wsRelative = reverse.get(relative) || relative;
    const source = path.resolve(wsRoot, wsRelative);
    if (!isInside(source, wsRoot)) {
      outside.push(relative);
      continue;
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
  ["team_dispatch", "Dispatch a task card. member/think cards may fan out to 2-4 models via `models`."],
  ["team_status", "Show task or group status; can wait up to 600 seconds for completion."],
  ["team_result", "Read a task's result text and diff."],
  ["team_apply", "After review, copy a labor task's changes back into its workdir."],
  ["team_review", "Record the final review verdict (pass/rework/fail)."],
  ["team_models", "List dispatchable models and the default model per role."]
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
      role: { type: "string", enum: ["lead", "think", "member", "labor"], description: "labor edits files in a copy; think/member are read-only and reply with an opinion; lead coordinates" },
      workdir: str("Working directory; must be inside one of the configured workspace_roots"),
      model: { type: "string", enum: modelIds, description: "Omit to use the role default; see team_models" },
      models: { type: "array", items: { type: "string", enum: modelIds }, minItems: 2, maxItems: 4, description: "member/think only: send one card to 2-4 models" },
      write_domain: { type: "array", items: { type: "string" }, minItems: 1, description: "labor only and required: paths relative to workdir that may change, e.g. [\"calc.js\"]" },
      context_files: { type: "array", items: { type: "string" }, description: "Absolute paths (inside workspace_roots) to copy into the task as read-only context" },
      deadline_min: { type: "number", description: "Timeout in minutes (default 30)" },
      effort: { type: "string", enum: ["low", "medium", "high", "xhigh"], description: "Reasoning effort for codex members; low/medium is much faster for small edits" },
      mode: { type: "string", description: "Free-form mode tag, default read" }
    },
    required: ["goal", "acceptance", "role", "workdir"]
  },
  team_status: {
    type: "object",
    properties: { ...taskId, group_id: str("group id of a fan-out dispatch"), wait_seconds: { type: "number", description: "Max seconds to wait, capped at 600" } }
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
if (require.main === module) {
  // 路由是可选组件：只有配置里显式 router.start_with_bridge=true 才顺带拉起；失败只记 stderr，不影响 MCP。
  if (cfg.router.start_with_bridge && process.env.AGENT_TEAM_NO_ROUTER !== "1") {
    try {
      require("./router.cjs").start().catch((error) => console.error("ell-router failed to start:", error && error.message));
    } catch (error) {
      console.error("ell-router failed to start:", error && error.message);
    }
  }
  process.stdin.setEncoding("utf8");
  // 宿主关掉 MCP 时 stdin 结束；若顺带起了路由，它的监听会让进程常驻，所以显式退出。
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

module.exports = { dispatch, status, result, apply, review, models, checkCard, checkOverlap, handle };
