"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const config = require("./config.cjs").current();

const TEAM_ROOT = config.paths.team_root;
const RUNTIME_ROOT = config.paths.runtime_root;
const TASKS_ROOT = config.paths.tasks;
const LEDGER = config.paths.ledger;

// 函数用途说明。
function ensureDir(directory) {
  fs.mkdirSync(directory, { recursive: true });
}

const TASK_ID_PATTERN = /^t-\d{8}-\d{6}-[0-9a-f]{4}$/;

// 校验 task_id，防止路径穿越。
function taskDir(id) {
  if (typeof id !== "string" || !TASK_ID_PATTERN.test(id)) throw new Error("invalid task id: " + String(id));
  return path.join(TASKS_ROOT, id);
}

// 函数用途说明。
function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const temporary = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(temporary, text, "utf8");
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.renameSync(temporary, file);
  }
}

// 函数用途说明。
function writeJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + "\n");
}

// 函数用途说明。
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// 函数用途说明。
function updateStatus(id, patch) {
  const file = path.join(taskDir(id), "status.json");
  const next = Object.assign({}, readJson(file, {}), patch, { updated_at: new Date().toISOString() });
  writeJson(file, next);
  return next;
}

// 函数用途说明。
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

// 函数用途说明。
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

// 函数用途说明。
function appendLedger(entry) {
  ensureDir(path.dirname(LEDGER));
  fs.appendFileSync(LEDGER, JSON.stringify(Object.assign({ at: new Date().toISOString() }, entry)) + "\n", "utf8");
}

// 函数用途说明。
function listTaskIds() {
  ensureDir(TASKS_ROOT);
  return fs.readdirSync(TASKS_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
}

// 函数用途说明。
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

module.exports = { config, TEAM_ROOT, RUNTIME_ROOT, TASKS_ROOT, LEDGER, ensureDir, taskDir, atomicWrite, writeJson, readJson, updateStatus, newTaskId, createTask, appendLedger, listTaskIds, readTask };
