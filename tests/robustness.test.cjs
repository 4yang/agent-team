// 稳健性：流式哈希、死进程不占写域/报 interrupted、等待预算、错误截断、回退重置、状态写入不被空对象覆盖。
const setup = require("./helpers/setup.cjs");
process.env.AGENT_TEAM_NO_RUN = "1";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const store = require("../lib/store.cjs");
const bridge = require("../bridge.cjs");
const runner = require("../runner.cjs");

const root = path.join(setup.workspace, "robustness");
fs.mkdirSync(root, { recursive: true });
const labor = (domain, extra) => Object.assign({ goal: "test task", acceptance: "test acceptance: result.md has three lines", role: "labor", model: "worker", workdir: root, write_domain: [domain] }, extra || {});

test("sha streams files (matches crypto, handles empty and non-file)", () => {
  const file = path.join(root, "h.bin");
  const data = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
  fs.writeFileSync(file, data);
  assert.equal(runner.sha(file), crypto.createHash("sha256").update(data).digest("hex"));
  fs.writeFileSync(path.join(root, "e.bin"), "");
  assert.equal(runner.sha(path.join(root, "e.bin")), crypto.createHash("sha256").digest("hex"));
  assert.equal(runner.sha(root), null);
});

test("a dead running task is reaped to interrupted and stops holding its write_domain", () => {
  const first = bridge.dispatch(labor("dead.js"));
  store.updateStatus(first.task_id, { status: "running", runner_pid: 2147483000 });
  const file = path.join(store.taskDir(first.task_id), "status.json");
  store.writeJson(file, Object.assign(store.readJson(file, {}), { updated_at: new Date(Date.now() - 120000).toISOString() }));
  assert.equal(bridge.findOverlap(labor("dead.js")), null);
  const status = store.readTask(first.task_id).status;
  assert.equal(status.status, "interrupted");
  assert.match(status.reason, /runner process is gone/);
});

test("a live running task still holds its write_domain", () => {
  const first = bridge.dispatch(labor("live.js"));
  store.updateStatus(first.task_id, { status: "running", runner_pid: process.pid });
  assert.equal(bridge.findOverlap(labor("live.js")), first.task_id);
});

test("team_status reports interrupted for a dead runner and running for a live one", async () => {
  const dead = bridge.dispatch(labor("sdead.js"));
  store.updateStatus(dead.task_id, { status: "running", runner_pid: 99999999 });
  const file = path.join(store.taskDir(dead.task_id), "status.json");
  store.writeJson(file, Object.assign(store.readJson(file, {}), { updated_at: new Date(Date.now() - 60000).toISOString() }));
  assert.equal((await bridge.status({ task_id: dead.task_id })).status, "interrupted");
  const live = bridge.dispatch(labor("slive.js"));
  store.updateStatus(live.task_id, { status: "running", runner_pid: process.pid });
  assert.equal((await bridge.status({ task_id: live.task_id })).status, "running");
});

test("an exhausted wait budget returns a hint immediately", async () => {
  const id = bridge.dispatch(labor("budget.js")).task_id;
  store.updateStatus(id, { status: "running", runner_pid: process.pid });
  const old = process.env.AGENT_TEAM_WAIT_BUDGET_SECONDS;
  process.env.AGENT_TEAM_WAIT_BUDGET_SECONDS = "1";
  try {
    const started = Date.now();
    const status = await bridge.status({ task_id: id, wait_seconds: 30 });
    assert.ok(Date.now() - started < 2000);
    assert.match(status.hint, /report progress/);
  } finally {
    if (old === undefined) delete process.env.AGENT_TEAM_WAIT_BUDGET_SECONDS; else process.env.AGENT_TEAM_WAIT_BUDGET_SECONDS = old;
  }
});

test("long errors are clipped in status.json and the ledger", () => {
  const first = bridge.dispatch(labor("clip.js"));
  const big = "A".repeat(3000000) + "END";
  store.updateStatus(first.task_id, { primary_error: big });
  const size = fs.statSync(path.join(store.taskDir(first.task_id), "status.json")).size;
  assert.ok(size < 20000, "status.json size " + size);
  assert.match(store.readTask(first.task_id).status.primary_error, /已截断/);
  store.appendLedger({ task_id: first.task_id, status: "failed", error: big });
  const lines = fs.readFileSync(store.LEDGER, "utf8").trim().split("\n");
  assert.ok(lines[lines.length - 1].length < 20000);
  assert.equal(store.clipText("short").length, 5);
  assert.ok(Buffer.byteLength(store.clipText("中".repeat(20000)), "utf8") <= 8300);
});

test("updateStatus refuses to overwrite a corrupt status.json and keeps original_hashes", () => {
  const first = bridge.dispatch(labor("corrupt.js"));
  store.updateStatus(first.task_id, { original_hashes: { a: "1" } });
  const file = path.join(store.taskDir(first.task_id), "status.json");
  const good = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, good.slice(0, 20));
  assert.throws(() => store.updateStatus(first.task_id, { status: "running" }), /unreadable/);
  assert.equal(fs.readFileSync(file, "utf8"), good.slice(0, 20));
  fs.writeFileSync(file, good);
  assert.deepEqual(store.updateStatus(first.task_id, { status: "running" }).original_hashes, { a: "1" });
});

test("atomicWrite overwrites an existing file without leaving temp files", () => {
  const file = path.join(root, "aw.json");
  store.atomicWrite(file, "1");
  store.atomicWrite(file, "2");
  assert.equal(fs.readFileSync(file, "utf8"), "2");
  assert.equal(fs.readdirSync(root).filter((name) => name.startsWith("aw.json.tmp-")).length, 0);
});

test("resetWorkspace clears ws (used before fallback and format retry)", () => {
  const first = bridge.dispatch(labor("rw.js"));
  const ws = path.join(store.taskDir(first.task_id), "ws");
  fs.writeFileSync(path.join(ws, "half.txt"), "half done");
  runner.resetWorkspace(first.task_id);
  assert.equal(fs.existsSync(path.join(ws, "half.txt")), false);
});

test("fallback appends to log.txt and resets the workspace", async () => {
  const dir = path.join(root, "fb");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.txt"), "original\n");
  const cfgFile = require("../lib/config.cjs").current();
  cfgFile.fallback.worker = "reviewer";
  const id = store.createTask({ goal: "g", acceptance: "a longer acceptance", role: "labor", model: "worker", workdir: dir, write_domain: ["a.txt"] });
  try {
    await runner.execute(id);
  } finally {
    delete cfgFile.fallback.worker;
  }
  const log = fs.readFileSync(path.join(store.taskDir(id), "log.txt"), "utf8");
  assert.match(log, /fallback to reviewer/);
  assert.match(log, /codex executable not found/);
});


test("corrupt status in one task is skipped by status listing and overlap scan", async () => {
  const first = bridge.dispatch(labor("broken-status.js"));
  const file = path.join(store.taskDir(first.task_id), "status.json");
  fs.writeFileSync(file, "{ broken", "utf8");
  assert.doesNotThrow(() => bridge.findOverlap(labor("other-status.js")));
  await assert.doesNotReject(() => bridge.status({}));
});

test("resetWorkspace restores the first base snapshot and keeps original hashes", () => {
  const dir = path.join(root, "baseline");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "original\n", "utf8");
  const card = { goal: "g", acceptance: "a longer acceptance", role: "labor", model: "worker", workdir: dir, write_domain: ["a.txt"] };
  const id = store.createTask(card);
  runner.copyInputs(card, id);
  const firstHash = store.readTask(id).status.original_hashes["a.txt"];
  fs.writeFileSync(file, "external\n", "utf8");
  fs.writeFileSync(path.join(store.taskDir(id), "ws", "a.txt"), "partial\n", "utf8");
  runner.resetWorkspace(id);
  assert.equal(fs.readFileSync(path.join(store.taskDir(id), "ws", "a.txt"), "utf8"), "original\n");
  assert.equal(store.readTask(id).status.original_hashes["a.txt"], firstHash);
});


test("a queued task with a dead runner is reaped", () => {
  const first = bridge.dispatch(labor("queued-dead.js"));
  store.updateStatus(first.task_id, { runner_pid: 2147483000 });
  const file = path.join(store.taskDir(first.task_id), "status.json");
  store.writeJson(file, Object.assign(store.readJson(file, {}), { updated_at: new Date(Date.now() - 120000).toISOString() }));
  assert.equal(bridge.findOverlap(labor("queued-dead.js")), null);
  assert.equal(store.readTask(first.task_id).status.status, "interrupted");
});
