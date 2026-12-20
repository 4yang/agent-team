const setup = require("./helpers/setup.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { progressLine, statusFor } = require("../tools/wait.cjs");

const NODE = process.execPath;
const TASK = "t-20300101-000001-0001";
const TASK2 = "t-20300101-000002-0002";
const GROUP = "g-test-abcdef";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-wait-"));
  return {
    root,
    task(id, status, extra = {}, groupId) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "card.json"), JSON.stringify({ group_id: groupId }));
      fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ status, model: "worker", secs: 7, updated_at: new Date().toISOString(), ...extra }));
      fs.writeFileSync(path.join(dir, "result.md"), "line 1\nline 2\nline 3\nline 4\n");
      return dir;
    },
    run(args) {
      return spawnSync(NODE, [path.join(__dirname, "../tools/wait.cjs"), ...args], {
        encoding: "utf8", env: { ...process.env, TEAM_TASKS_DIR: root }
      });
    },
    laterWrite(file, value, delay = 80) {
      const script = "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], process.argv[2]), Number(process.argv[3]))";
      spawn(NODE, ["-e", script, file, JSON.stringify(value), String(delay)], { stdio: "ignore", windowsHide: true });
    },
    close() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

test("all done: exit 0 and a summary with the first three result lines", () => {
  const f = fixture();
  try {
    f.task(TASK, "done");
    const result = f.run([TASK, "--poll-sec", "0.05"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /line 1 \/ line 2 \/ line 3/);
    assert.doesNotMatch(result.stdout, /line 4/);
  } finally { f.close(); }
});

test("a failed task gives exit 1", () => {
  const f = fixture();
  try {
    f.task(TASK, "failed");
    assert.equal(f.run([TASK]).status, 1);
  } finally { f.close(); }
});

test("waits for a running task, then finishes", () => {
  const f = fixture();
  try {
    const dir = f.task(TASK, "running");
    f.laterWrite(path.join(dir, "status.json"), { status: "done", model: "worker", secs: 1, updated_at: new Date().toISOString() });
    const result = f.run([TASK, "--poll-sec", "0.05", "--max-min", "1"]);
    assert.equal(result.status, 0);
  } finally { f.close(); }
});

test("a waiting (queued behind a write domain) task counts as still running", () => {
  assert.match(progressLine([{ id: TASK, status: "waiting" }, { id: TASK2, status: "done" }]), /1 个结束，1 个还在跑/);
});

test("a group id expands to its tasks; --any returns on the first finished", () => {
  const f = fixture();
  try {
    f.task(TASK, "done", {}, GROUP);
    f.task(TASK2, "running", { runner_pid: process.pid }, GROUP);
    const result = f.run([GROUP, "--any", "--poll-sec", "0.05"]);
    assert.equal(result.status, 0);
  } finally { f.close(); }
});

test("a dead runner is reported as stale", () => {
  const f = fixture();
  try {
    f.task(TASK, "running", { runner_pid: 99999999, updated_at: new Date(Date.now() - 600000).toISOString() });
    assert.equal(statusFor(TASK, f.root).status, "stale");
  } finally { f.close(); }
});

test("timeout gives exit 2 and bad ids give exit 3", () => {
  const f = fixture();
  try {
    f.task(TASK, "running", { runner_pid: process.pid });
    const timeout = f.run([TASK, "--max-min", "0.001", "--poll-sec", "0.05"]);
    assert.equal(timeout.status, 2);
    assert.equal(f.run(["bad-id"]).status, 3);
  } finally { f.close(); }
});
