#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const TASK_ID = /^t-\d{8}-\d{6}-[0-9a-f]{4}$/;
const GROUP_ID = /^g-[a-z0-9]+-[0-9a-f]{6}$/;
const ACTIVE = new Set(["queued", "running", "waiting"]);
const SUCCESS = new Set(["done", "applied", "superseded"]);
const FAILURE = new Set(["failed", "interrupted", "rejected", "timeout", "stale"]);
const TERMINAL = new Set([...SUCCESS, ...FAILURE]);

function parseArgs(argv) {
  const options = { any: false, maxMin: 180, pollSec: 15, ids: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--any") options.any = true;
    else if (arg === "--max-min" || arg === "--poll-sec") {
      const raw = argv[++i];
      const value = Number(raw);
      if (raw === undefined || !Number.isFinite(value) || value <= 0) throw new Error(`参数无效: ${arg}`);
      if (arg === "--max-min") options.maxMin = value;
      else options.pollSec = value;
    } else if (arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
    else options.ids.push(arg);
  }
  if (!options.ids.length) throw new Error("至少需要一个任务 id 或 group_id");
  for (const id of options.ids) {
    if (!TASK_ID.test(id) && !GROUP_ID.test(id)) throw new Error(`id 格式无效: ${id}`);
  }
  return options;
}

// 任务目录：TEAM_TASKS_DIR 优先，否则取配置里的 runtime_root/tasks。
function tasksDir() {
  if (process.env.TEAM_TASKS_DIR) return path.resolve(process.env.TEAM_TASKS_DIR);
  return require("../lib/config.cjs").current().paths.tasks;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return null; }
}

function expandIds(requested, root) {
  const taskIds = new Set();
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const id of requested) {
    if (TASK_ID.test(id)) {
      if (!entries.some((entry) => entry.isDirectory() && entry.name === id)) throw new Error(`任务不存在: ${id}`);
      taskIds.add(id);
      continue;
    }
    let found = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || !TASK_ID.test(entry.name)) continue;
      const card = readJson(path.join(root, entry.name, "card.json"));
      if (card && card.group_id === id) { taskIds.add(entry.name); found = true; }
    }
    if (!found) throw new Error(`group_id 不存在: ${id}`);
  }
  return [...taskIds];
}

function processExists(pid) {
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return error && error.code !== "ESRCH"; }
}

function statusFor(id, root, now = Date.now()) {
  const status = readJson(path.join(root, id, "status.json"));
  if (!status || typeof status !== "object") return null;
  let name = String(status.status || "unknown");
  if (ACTIVE.has(name) && status.runner_pid !== undefined && status.runner_pid !== null && status.runner_pid !== ""
      && !processExists(status.runner_pid)) {
    const updated = Date.parse(status.updated_at || "");
    if (Number.isFinite(updated) && now - updated > 120000) name = "stale";
  }
  return {
    id,
    model: typeof status.model === "string" ? status.model : "",
    status: name,
    secs: status.secs === undefined || status.secs === null ? "" : String(status.secs),
    updated_at: typeof status.updated_at === "string" ? status.updated_at : ""
  };
}

function readExcerpt(id, root) {
  try {
    return fs.readFileSync(path.join(root, id, "result.md"), "utf8")
      .split(/\r?\n/).slice(0, 3).join(" / ").slice(0, 300);
  } catch { return ""; }
}

function counts(records) {
  return {
    ended: records.filter((item) => item && TERMINAL.has(item.status)).length,
    running: records.filter((item) => !item || ACTIVE.has(item.status)).length,
    success: records.filter((item) => item && SUCCESS.has(item.status)).length,
    failure: records.filter((item) => item && FAILURE.has(item.status)).length
  };
}

function progressLine(records) {
  const value = counts(records);
  return `进度：${value.ended} 个结束，${value.running} 个还在跑`;
}

function printSummary(records, root) {
  for (const item of records) {
    const current = item || { id: "unknown", model: "", status: "读取中", secs: "" };
    const excerpt = readExcerpt(current.id, root);
    const resultPath = path.join(root, current.id, "result.md");
    process.stdout.write(`${current.id} | ${current.model} | ${current.status} | ${current.secs} 秒 | ${resultPath} | ${excerpt}\n`);
  }
  const value = counts(records);
  process.stdout.write(`汇总：${value.success} 个成功，${value.failure} 个失败，${value.running} 个还在跑\n`);
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function main(argv = process.argv.slice(2)) {
  let options;
  try { options = parseArgs(argv); }
  catch (error) { process.stderr.write(`${error.message}\n`); return 3; }
  const root = tasksDir();
  let ids;
  try { ids = expandIds(options.ids, root); }
  catch (error) { process.stderr.write(`${error.message}\n`); return 3; }
  const deadline = Date.now() + options.maxMin * 60000;
  let nextProgress = Date.now() + 5 * 60000;
  let records = ids.map((id) => statusFor(id, root));
  while (true) {
    const terminal = records.filter((item) => item && TERMINAL.has(item.status)).length;
    if ((options.any && terminal > 0) || (!options.any && terminal === records.length)) break;
    if (Date.now() >= deadline) {
      printSummary(records, root);
      process.stdout.write(`超时未结束：${records.filter((item) => !item || !TERMINAL.has(item.status)).map((item, i) => item ? item.id : ids[i]).join(", ")}\n`);
      return 2;
    }
    const delay = Math.min(options.pollSec * 1000, deadline - Date.now());
    await sleep(delay);
    records = ids.map((id) => statusFor(id, root));
    if (Date.now() >= nextProgress) {
      process.stdout.write(`${progressLine(records)}\n`);
      nextProgress = Date.now() + 5 * 60000;
    }
  }
  printSummary(records, root);
  return records.some((item) => !item || FAILURE.has(item.status)) ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 3;
  });
}

module.exports = { tasksDir, parseArgs, expandIds, statusFor, counts, progressLine, main };
