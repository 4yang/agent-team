// 收单与排队：写域冲突改排队、done 超时放写域、收单预检、模型连续失败熔断、交付格式检查、测试不写真实账本。
const setup = require("./helpers/setup.cjs");
process.env.AGENT_TEAM_NO_RUN = "1";
process.env.AGENT_TEAM_WAIT_POLL_MS = "50";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const store = require("../lib/store.cjs");
const bridge = require("../bridge.cjs");
const runner = require("../runner.cjs");

const root = path.join(setup.workspace, "queue-guards");
fs.mkdirSync(root, { recursive: true });

const labor = (domain, extra) => Object.assign({ goal: "test task", acceptance: "test acceptance: result.md has three lines", role: "labor", model: "worker", workdir: root, write_domain: [domain] }, extra || {});

test("tests use a temporary ledger", () => {
  assert.ok(path.resolve(store.LEDGER).startsWith(path.resolve(setup.base)));
});

test("overlap with a running task queues instead of rejecting", () => {
  const first = bridge.dispatch(labor("q.js"));
  store.updateStatus(first.task_id, { status: "running" });
  const second = bridge.dispatch(labor("q.js"));
  assert.equal(second.waiting_for, first.task_id);
  assert.equal(store.readTask(second.task_id).status.status, "waiting");
});

test("a waiting task only waits for earlier tasks (no deadlock)", () => {
  const a = bridge.dispatch(labor("dl.js"));
  store.updateStatus(a.task_id, { status: "running" });
  const b = bridge.dispatch(labor("dl.js"));
  assert.equal(bridge.findOverlap(store.readTask(a.task_id).card, a.task_id), null);
  assert.equal(bridge.findOverlap(store.readTask(b.task_id).card, b.task_id), a.task_id);
});

test("a done task older than the hold window releases its write_domain", () => {
  const first = bridge.dispatch(labor("old.js"));
  const file = path.join(store.taskDir(first.task_id), "status.json");
  store.writeJson(file, Object.assign(store.readJson(file, {}), { status: "done", updated_at: new Date(Date.now() - bridge.DONE_HOLD_MS - 60000).toISOString() }));
  assert.equal(bridge.findOverlap(labor("old.js")), null);
  store.updateStatus(first.task_id, { status: "done" });
  assert.equal(bridge.findOverlap(labor("old.js")), first.task_id);
});

test("waitForDomain resolves once the blocker finishes", async () => {
  const first = bridge.dispatch(labor("w.js"));
  store.updateStatus(first.task_id, { status: "running" });
  const second = bridge.dispatch(labor("w.js"));
  setTimeout(() => store.updateStatus(first.task_id, { status: "applied" }), 150);
  await runner.waitForDomain(store.readTask(second.task_id).card, second.task_id);
  assert.equal(store.readTask(second.task_id).status.blocked_by, first.task_id);
});

test("intake rejects a read-only workdir that is too large", () => {
  const dir = path.join(root, "wide");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 2001; i += 1) fs.writeFileSync(path.join(dir, "f" + i + ".txt"), "x");
  assert.throws(() => bridge.dispatch({ goal: "g", acceptance: "a longer acceptance", role: "think", model: "reviewer", workdir: dir }), /workdir too large/);
});

test("intake rejects labor inputs that do not fit the model", () => {
  const big = path.join(root, "big");
  fs.mkdirSync(big, { recursive: true });
  for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(big, "f" + i + ".txt"), "x".repeat(190000));
  assert.throws(() => bridge.dispatch(labor("big")), /inputs too large/);
});

test("intake warns on a thin acceptance and a missing output_format", () => {
  const reply = bridge.dispatch(Object.assign(labor("warn.js"), { acceptance: "ok" }));
  assert.equal(reply.warnings.length, 2);
  const quiet = bridge.dispatch(Object.assign(labor("quiet.js"), { output_format: "jsonl" }));
  assert.equal(quiet.warnings, undefined);
});

test("invalid output fields are rejected", () => {
  assert.throws(() => bridge.dispatch(labor("o1.js", { output_format: "xml" })), /invalid output_format/);
  assert.throws(() => bridge.dispatch(labor("o2.js", { output_file: "../x.json" })), /invalid output_file/);
  assert.throws(() => bridge.dispatch(labor("o3.js", { required_fields: [1] })), /required_fields/);
});

test("circuit breaker pauses a model after 3 straight failures and ignores non-model errors", () => {
  const now = new Date().toISOString();
  const line = (status, extra) => JSON.stringify(Object.assign({ at: now, task_id: "x", role: "labor", model: "gamma", status }, extra || {})) + "\n";
  fs.appendFileSync(store.LEDGER, line("done") + line("failed") + line("timeout") + line("failed", { primary_error: "copy inputs: workdir too large" }));
  assert.equal(bridge.modelPaused("gamma"), null);
  fs.appendFileSync(store.LEDGER, line("failed", { error: "http 502" }));
  assert.match(bridge.modelPaused("gamma"), /failed/);
  assert.throws(() => bridge.dispatch(Object.assign(labor("cb.js"), { model: "gamma" })), /paused/);
  assert.ok(bridge.dispatch(Object.assign(labor("cb2.js"), { model: "gamma", allow_paused_model: true })).task_id);
  fs.appendFileSync(store.LEDGER, line("done"));
  assert.equal(bridge.modelPaused("gamma"), null);
});

test("checkOutput validates json/jsonl, required fields and encoding", () => {
  const { task_id: id } = bridge.dispatch(labor("out.jsonl", { output_format: "jsonl", required_fields: ["code", "qty"] }));
  const card = store.readTask(id).card;
  const result = path.join(store.taskDir(id), "ws", "result.md");
  fs.writeFileSync(result, "this is prose, not JSON\n", "utf8");
  assert.match(runner.checkOutput(card, id), /not valid JSON|不是合法 JSON/);
  fs.writeFileSync(result, '{"code":"600000","qty":100}\n{"code":"000001"}\n', "utf8");
  assert.match(runner.checkOutput(card, id), /缺字段 qty/);
  fs.writeFileSync(result, '{"code":"600000","qty":100}\n', "utf8");
  assert.equal(runner.checkOutput(card, id), null);
  fs.writeFileSync(result, "锟斤拷锟斤拷 锟斤拷 \uFFFD", "utf8");
  assert.match(runner.checkOutput(Object.assign({}, card, { output_format: "md" }), id), /乱码/);
  fs.writeFileSync(result, "???? ???? ????", "utf8");
  assert.match(runner.checkOutput(Object.assign({}, card, { output_format: "md", goal: "写一段中文总结" }), id), /问号/);
  fs.rmSync(result);
  assert.match(runner.checkOutput(card, id), /没有交付文件/);
});

test("the prompt carries the output format and the retry feedback", () => {
  const { task_id: id } = bridge.dispatch(labor("p.jsonl", { output_format: "jsonl", required_fields: ["code"], format_feedback: "line 1 is not valid JSON" }));
  runner.copyInputs(store.readTask(id).card, id);
  const prompt = runner.buildPrompt(store.readTask(id).card, id);
  assert.match(prompt, /合法的 JSONL/);
  assert.match(prompt, /字段 code/);
  assert.match(prompt, /上一次交回的结果没通过格式检查/);
  assert.match(prompt, /不要递归扫描整个目录/);
});


test("dispatch lock is released after atomic overlap check and create", () => {
  const reply = bridge.dispatch(labor("dispatch-lock.js"));
  assert.ok(reply.task_id);
  assert.equal(fs.existsSync(path.join(setup.runtime, "dispatch.lock")), false);
});
