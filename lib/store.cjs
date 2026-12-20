"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const config = require("./config.cjs").current();

const TEAM_ROOT = config.paths.team_root;
const RUNTIME_ROOT = config.paths.runtime_root;
const TASKS_ROOT = config.paths.tasks;
// 账本路径：AGENT_TEAM_LEDGER 显式指定优先；node --test 运行时（含其派生的 runner 子进程，
// 它们继承 NODE_TEST_CONTEXT）若没指定，改写到临时账本，免得测试污染真实账本。
const LEDGER = process.env.AGENT_TEAM_LEDGER
  || (process.env.NODE_TEST_CONTEXT ? path.join(require("node:os").tmpdir(), "agent-team-test-ledger.jsonl") : config.paths.ledger);

// 确保目录存在。
function ensureDir(directory) {
  fs.mkdirSync(directory, { recursive: true });
}

const TASK_ID_PATTERN = /^t-\d{8}-\d{6}-[0-9a-f]{4}$/;

// 校验 task_id，防止路径穿越。
function taskDir(id) {
  if (typeof id !== "string" || !TASK_ID_PATTERN.test(id)) throw new Error("invalid task id: " + String(id));
  return path.join(TASKS_ROOT, id);
}

// 同步睡眠（用于短暂重试）。
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

// ????????????? status.json ???????????????????????????
function withFileLock(file, fn, timeoutMs = 30000) {
  ensureDir(path.dirname(file));
  const started = Date.now();
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(file, "wx");
      fs.writeSync(fd, String(process.pid));
      break;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(file);
        if (Date.now() - stat.mtimeMs > timeoutMs) fs.rmSync(file, { force: true });
      } catch {}
      if (Date.now() - started >= timeoutMs) throw new Error("lock timeout: " + file);
      sleepSync(10);
    }
  }
  try { return fn(); }
  finally {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}

// 临时文件 + rename 覆盖；Windows 上目标被占用（EPERM/EBUSY/EACCES）时重试，不再先删后改名（有空窗）。
function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const temporary = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(temporary, text, "utf8");
  let last;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { fs.renameSync(temporary, file); return; }
    catch (error) {
      last = error;
      if (!["EPERM", "EBUSY", "EACCES", "ENOENT"].includes(error && error.code)) break;
      sleepSync(20 * (attempt + 1));
    }
  }
  try { fs.rmSync(temporary, { force: true }); } catch {}
  throw last;
}

// 写进 status.json / 账本的长文本截断到头尾合计 <= limit 字节，完整内容只在 log.txt。
const CLIP_LIMIT = 8192;
function clipText(text, limit) {
  const max = limit || CLIP_LIMIT;
  const value = String(text);
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes <= max) return value;
  const keep = Math.max(200, Math.floor((max - 80) / 2));
  const head = Buffer.from(value, "utf8").subarray(0, keep).toString("utf8").replace(/\uFFFD+$/, "");
  const tail = Buffer.from(value, "utf8").subarray(bytes - keep).toString("utf8").replace(/^\uFFFD+/, "");
  return head + "\n…已截断 " + (bytes - 2 * keep) + " 字节…\n" + tail;
}
function clipFields(object) {
  const out = {};
  for (const [key, value] of Object.entries(object || {})) out[key] = typeof value === "string" ? clipText(value) : value;
  return out;
}

// 写 JSON 文件。
function writeJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + "\n");
}

// 读 JSON 文件，失败返回 fallback。
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// 严格读取 status.json：解析失败时重试，仍失败就抛错而不是返回空对象。
function readStatusStrict(file) {
  if (!fs.existsSync(file)) return {};
  let last;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { last = error; sleepSync(30 * (attempt + 1)); if (!fs.existsSync(file)) return {}; }
  }
  throw new Error("status.json unreadable, refuse to overwrite: " + file + ": " + String(last && last.message || last));
}

function updateStatus(id, patch) {
  const directory = taskDir(id);
  const file = path.join(directory, "status.json");
  return withFileLock(path.join(directory, "status.json.lock"), () => {
    const next = Object.assign({}, readStatusStrict(file), clipFields(patch), { updated_at: new Date().toISOString() });
    writeJson(file, next);
    return next;
  });
}

// 生成任务 id。
function newTaskId() {
  const now = new Date();
  const stamp = now.getUTCFullYear().toString()
    + String(now.getUTCMonth() + 1).padStart(2, "0")
    + String(now.getUTCDate()).padStart(2, "0") + "-"
    + String(now.getUTCHours()).padStart(2, "0")
    + String(now.getUTCMinutes()).padStart(2, "0")
    + String(now.getUTCSeconds()).padStart(2, "0");
  return "t-" + stamp + "-" + crypto.randomBytes(2).toString("hex");
}

// 创建任务目录和初始文件。
function createTask(card) {
  ensureDir(TASKS_ROOT);
  const id = newTaskId();
  const directory = taskDir(id);
  ensureDir(path.join(directory, "base"));
  ensureDir(path.join(directory, "ws"));
  writeJson(path.join(directory, "card.json"), Object.assign({}, card, { task_id: id, created_at: new Date().toISOString() }));
  writeJson(path.join(directory, "status.json"), { task_id: id, status: "queued", created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  atomicWrite(path.join(directory, "prompt.md"), "");
  atomicWrite(path.join(directory, "result.md"), "");
  atomicWrite(path.join(directory, "diff.patch"), "");
  atomicWrite(path.join(directory, "log.txt"), "");
  return id;
}

// 追加一条账本记录（长文本截断）。
function appendLedger(entry) {
  ensureDir(path.dirname(LEDGER));
  fs.appendFileSync(LEDGER, JSON.stringify(Object.assign({ at: new Date().toISOString() }, clipFields(entry))) + "\n", "utf8");
}

// 按时间倒序列出任务 id。
function listTaskIds() {
  ensureDir(TASKS_ROOT);
  return fs.readdirSync(TASKS_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
}

// 读取任务的卡片、状态、结果和 diff。
function readTask(id) {
  const directory = taskDir(id);
  return {
    id,
    dir: directory,
    card: readJson(path.join(directory, "card.json"), null),
    status: readJson(path.join(directory, "status.json"), null),
    result: fs.existsSync(path.join(directory, "result.md")) ? fs.readFileSync(path.join(directory, "result.md"), "utf8") : "",
    diff: fs.existsSync(path.join(directory, "diff.patch")) ? fs.readFileSync(path.join(directory, "diff.patch"), "utf8") : ""
  };
}

// 文件 SHA-256（流式读取：超过 2 GiB 的文件整体 readFileSync 会抛错）。非普通文件返回 null。
function fileSha256(file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

module.exports = { fileSha256, config, TEAM_ROOT, RUNTIME_ROOT, TASKS_ROOT, LEDGER, ensureDir, taskDir, atomicWrite, writeJson, readJson, readStatusStrict, clipText, withFileLock, updateStatus, newTaskId, createTask, appendLedger, listTaskIds, readTask };
