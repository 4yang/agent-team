"use strict";

const setup = require("./helpers/setup.cjs");
process.env.AGENT_TEAM_NO_RUN = "1"; // 不真调模型
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const store = require("../lib/store.cjs");
const paths = require("../lib/paths.cjs");
const bridge = require("../bridge.cjs");
const runner = require("../runner.cjs");
const cfg = store.config;
const root = path.join(setup.workspace, "selftest-" + process.pid);
fs.mkdirSync(root, { recursive: true });

function taskWithFiles(name) {
  const id = store.createTask({ goal: "test", acceptance: "test", role: "labor", model: "worker", workdir: root, write_domain: [name] });
  return { id, dir: store.taskDir(id) };
}

function hashOf(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

test("config resolves runtime paths from the config file, not from personal paths", () => {
  assert.equal(cfg.file, setup.configFile);
  assert.equal(cfg.paths.runtime_root, setup.runtime);
  assert.equal(cfg.paths.tasks, path.join(setup.runtime, "tasks"));
  assert.deepEqual(cfg.workspace_roots, [setup.workspace]);
  assert.equal(cfg.backends.codex.labor_sandbox, "workspace-write");
  assert.equal(cfg.router.start_with_bridge, false);
});



test("public config defaults persistent lead to false", () => {
  const configModule = require("../lib/config.cjs");
  const raw = JSON.parse(fs.readFileSync(setup.configFile, "utf8"));
  delete raw.router.persistent_lead;
  delete raw.router.persistent_require_client_session;
  const file = path.join(setup.base, "public-default-config.json");
  fs.writeFileSync(file, JSON.stringify(raw), "utf8");
  assert.equal(configModule.load(file).router.persistent_lead, false);
  assert.equal(configModule.load(file).router.persistent_require_client_session, true);
});
test("path containment uses path semantics instead of lowercase prefix matching", () => {
  const base = path.join(setup.workspace, "proj");
  assert.equal(paths.isInside(path.join(base, "a", "b.txt"), base), true);
  assert.equal(paths.isInside(base, base), true);
  assert.equal(paths.isInside(base + "-evil", base), false);
  assert.equal(paths.isInside(path.join(base, "..", "other"), base), false);
  assert.equal(paths.isInside(path.join(base, "..foo"), base), true);
  if (process.platform === "win32") {
    assert.equal(paths.isInside(path.join(base.toUpperCase(), "x"), base), true);
  } else {
    assert.equal(paths.isInside(path.join(base.toUpperCase(), "x"), base), false);
  }
  assert.equal(paths.overlaps(path.join(base, "a"), path.join(base, "a", "b")), true);
  assert.equal(paths.overlaps(path.join(base, "a"), path.join(base, "ab")), false);
});

test("checkCard enforces workspace_roots, blocked models and write_domain shape", () => {
  const card = { goal: "g", acceptance: "a", role: "member", workdir: root };
  assert.doesNotThrow(() => bridge.checkCard(card));
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { workdir: path.dirname(setup.workspace) })), /workspace_roots/);
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { model: "hidden" })), /model unavailable/);
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { model: "nope" })), /model unavailable/);
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { role: "labor", write_domain: ["../x"] })), /invalid write_domain/);
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { role: "labor", write_domain: [path.join(root, "x")] })), /invalid write_domain/);
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { context_files: [path.join(path.dirname(setup.workspace), "x.txt")] })), /context file outside/);
  assert.throws(() => bridge.checkCard(Object.assign({}, card, { goal: "use sk-abcdefghijklmnop1234" })), /secret-like/);
});

test("store atomic write", () => {
  const file = path.join(root, "atomic.json");
  store.writeJson(file, { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ok: true });
  assert.equal(fs.existsSync(file + ".tmp"), false);
});

test("write_domain overlap rejected", () => {
  const first = { goal: "a", acceptance: "b", role: "labor", workdir: root, write_domain: ["calc.js"] };
  const second = { goal: "c", acceptance: "d", role: "labor", workdir: root, write_domain: ["calc.js"] };
  const id = store.createTask(Object.assign({}, first, { model: "worker" }));
  store.updateStatus(id, { status: "running" });
  assert.throws(() => bridge.checkOverlap(second), /overlaps/);
});

test("latestExe selects newest executable at any depth", () => {
  const name = process.platform === "win32" ? "codex.exe" : "codex";
  const bin = path.join(root, "codex-bin");
  fs.mkdirSync(path.join(bin, "one", "two"), { recursive: true });
  fs.mkdirSync(path.join(bin, "three"), { recursive: true });
  const oldFile = path.join(bin, "one", name);
  const newFile = path.join(bin, "one", "two", name);
  const otherFile = path.join(bin, "three", name);
  for (const file of [oldFile, newFile, otherFile]) fs.writeFileSync(file, "x", "utf8");
  fs.utimesSync(oldFile, new Date(1000), new Date(1000));
  fs.utimesSync(otherFile, new Date(2000), new Date(2000));
  fs.utimesSync(newFile, new Date(3000), new Date(3000));
  assert.equal(runner.latestExe(bin), newFile);
});

test("changed_files uses base/ws hashes", () => {
  const { id, dir } = taskWithFiles("calc.js");
  fs.writeFileSync(path.join(dir, "base", "calc.js"), "module.exports = { add: (a,b) => a+b };\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "calc.js"), "module.exports = { add: (a,b) => a+b, mul: (a,b) => a*b };\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "result.md"), "ignored\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "PATHMAP.json"), "{}\n", "utf8");
  fs.mkdirSync(path.join(dir, "ws", "ctx"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ws", "ctx", "x.js"), "ignored\n", "utf8");
  assert.deepEqual(runner.changedFiles(id), ["calc.js"]);
});

test("diff keeps complete calc.js block only", (t) => {
  if (spawnSync("git", ["--version"], { windowsHide: true }).status !== 0) {
    t.skip("git not available");
    return;
  }
  const { id, dir } = taskWithFiles("calc.js");
  fs.writeFileSync(path.join(dir, "base", "calc.js"), "exports.add=(a,b)=>a+b;\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "calc.js"), "exports.add=(a,b)=>a+b;\nexports.mul=(a,b)=>a*b;\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "result.md"), "ignored\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "PATHMAP.json"), "{}\n", "utf8");
  fs.mkdirSync(path.join(dir, "ws", "ctx"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ws", "ctx", "x.js"), "ignored\n", "utf8");
  const diff = runner.makeDiff(id);
  assert.match(diff, /calc\.js/);
  assert.doesNotMatch(diff, /secret\.js|PATHMAP|ctx/);
  assert.match(diff, /exports\.mul/);
});

test("fan-out creates N tasks with one group_id", async () => {
  const result = bridge.dispatch({ goal: "count exports", acceptance: "answer", role: "member", workdir: root, models: ["alpha", "beta", "gamma"] });
  assert.equal(result.task_ids.length, 3);
  assert.equal(result.tasks.length, 3);
  const cards = result.task_ids.map((id) => store.readTask(id).card);
  assert.deepEqual(cards.map((card) => card.group_id), [result.group_id, result.group_id, result.group_id]);
  assert.deepEqual(cards.map((card) => card.model), ["alpha", "beta", "gamma"]);
  const status = await bridge.status({ group_id: result.group_id });
  assert.equal(status.tasks.length, 3);
  assert.ok(status.tasks.every((item) => typeof item.result === "string"));
});

test("dispatch uses role defaults from config", () => {
  const result = bridge.dispatch({ goal: "review", acceptance: "answer", role: "think", workdir: root });
  assert.equal(result.model, "reviewer");
  assert.equal(result.backend, "claude");
});

test("fallback preserves primary_error in status log and ledger", async () => {
  cfg.models.fail = { id: "fail", backend: "codex", upstream: "missing" };
  cfg.models.fail2 = { id: "fail2", backend: "codex", upstream: "missing2" };
  cfg.fallback.fail = "fail2";
  try {
    const file = path.join(root, "fallback.js");
    fs.writeFileSync(file, "module.exports = {};\n", "utf8");
    const id = store.createTask({ goal: "fallback", acceptance: "fail", role: "labor", model: "fail", workdir: root, write_domain: ["fallback.js"] });
    await runner.execute(id);
    const task = store.readTask(id);
    assert.equal(task.status.status, "failed");
    assert.equal(task.status.fallback_from, "fail");
    assert.match(task.status.primary_error, /codex executable not found/);
    assert.match(fs.readFileSync(path.join(task.dir, "log.txt"), "utf8"), /codex executable not found/);
    const ledger = fs.readFileSync(cfg.paths.ledger, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse).filter((item) => item.task_id === id).at(-1);
    assert.match(ledger.primary_error, /codex executable not found/);
    const entries = fs.readFileSync(cfg.paths.ledger, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse).filter((item) => item.task_id === id);
    assert.ok(entries.some((item) => item.status === "failed" && item.model === "fail"));
  } finally {
    delete cfg.models.fail;
    delete cfg.models.fail2;
    delete cfg.fallback.fail;
  }
});

test("http backend reads key from env, then key file entry", () => {
  const model = { id: "x", backend: "http", upstream: "u" };
  const saved = process.env.AGENT_TEAM_TEST_KEY;
  try {
    process.env.AGENT_TEAM_TEST_KEY = "env-key";
    assert.equal(runner.httpCredential(model), "env-key");
    delete process.env.AGENT_TEAM_TEST_KEY;
    assert.equal(runner.httpCredential(model), "");
    const keyFile = path.join(setup.base, "keys.json");
    fs.writeFileSync(keyFile, JSON.stringify([{ id: "other", apiKey: "k1" }, { id: "mine", apiKey: "k2" }]), "utf8");
    assert.equal(runner.httpCredential(Object.assign({}, model, { api_key_file: keyFile, api_key_file_entry: "mine" })), "k2");
    const textFile = path.join(setup.base, "key.txt");
    fs.writeFileSync(textFile, "plain-key\n", "utf8");
    assert.equal(runner.httpCredential(Object.assign({}, model, { api_key_file: textFile })), "plain-key");
    assert.equal(runner.httpEndpoint(model), "http://127.0.0.1:9/v1/chat/completions");
    assert.equal(runner.httpEndpoint(Object.assign({}, model, { base_url: "http://h/v2/" })), "http://h/v2/chat/completions");
  } finally {
    if (saved === undefined) delete process.env.AGENT_TEAM_TEST_KEY; else process.env.AGENT_TEAM_TEST_KEY = saved;
  }
});

test("read_source and check_change tools stay inside the task copy", () => {
  const ws = path.join(setup.base, "tool-ws");
  fs.mkdirSync(path.join(ws, "ctx"), { recursive: true });
  fs.writeFileSync(path.join(ws, "a.js"), "const a = 1;\nconst b = 2;\n", "utf8");
  fs.writeFileSync(path.join(ws, "ctx", "c.txt"), "context\n", "utf8");
  const files = new Map([["a.js", path.join(ws, "a.js")], [path.join("ctx", "c.txt"), path.join(ws, "ctx", "c.txt")]]);
  const sources = new Map([...files].map(([name, file]) => [name, fs.readFileSync(file, "utf8")]));
  const call = (name, args) => ({ id: "c", function: { name, arguments: JSON.stringify(args) } });
  const labor = { role: "labor" };
  assert.match(runner.runHttpTool(call("read_source", { file: "a.js", line: 2 }), labor, sources, files), /^2: const b = 2;/);
  assert.equal(runner.runHttpTool(call("read_source", { file: "../secret", line: 1 }), labor, sources, files), "rejected");
  assert.equal(runner.runHttpTool(call("check_change", { file: "a.js", before: "const b = 2;", after: "const b = ;" }), labor, sources, files), "rejected");
  assert.equal(runner.runHttpTool(call("check_change", { file: "a.js", before: "const b = 2;", after: "const b = 3;" }), { role: "member" }, sources, files), "rejected");
  assert.equal(runner.runHttpTool(call("check_change", { file: path.join("ctx", "c.txt"), before: "context", after: "changed" }), labor, sources, files), "rejected");
  assert.equal(runner.runHttpTool(call("check_change", { file: "a.js", before: "const b = 2;", after: "const b = 3;" }), labor, sources, files), "change accepted");
  assert.equal(fs.readFileSync(path.join(ws, "a.js"), "utf8"), "const a = 1;\nconst b = 3;\n");
});

test("read-only copy skips .git, node_modules and the runtime directory", () => {
  const workdir = path.join(setup.workspace, "copy-" + crypto.randomBytes(4).toString("hex"));
  fs.mkdirSync(path.join(workdir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(workdir, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(workdir, "src"), { recursive: true });
  fs.writeFileSync(path.join(workdir, ".git", "HEAD"), "ref\n", "utf8");
  fs.writeFileSync(path.join(workdir, "node_modules", "pkg", "index.js"), "x\n", "utf8");
  fs.writeFileSync(path.join(workdir, "src", "main.js"), "main\n", "utf8");
  const card = { goal: "g", acceptance: "a", role: "member", model: "alpha", workdir };
  const id = store.createTask(card);
  runner.copyInputs(card, id);
  const status = store.readTask(id).status;
  assert.deepEqual(status.files.map((entry) => entry.path.replaceAll("\\", "/")), ["src/main.js"]);
});

test("child process environment removes nested session variables", () => {
  const oldCodex = process.env.CODEX_NESTED_TEST;
  const oldHome = process.env.CODEX_HOME;
  const oldClaude = process.env.CLAUDECODE;
  const oldClaudeCode = process.env.CLAUDE_CODE_TEST;
  process.env.CODEX_NESTED_TEST = "remove";
  process.env.CODEX_HOME = "keep";
  process.env.CLAUDECODE = "remove";
  process.env.CLAUDE_CODE_TEST = "remove";
  const env = runner.childEnv();
  assert.equal(env.CODEX_NESTED_TEST, undefined);
  assert.equal(env.CODEX_HOME, "keep");
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_TEST, undefined);
  if (oldCodex === undefined) delete process.env.CODEX_NESTED_TEST; else process.env.CODEX_NESTED_TEST = oldCodex;
  if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
  if (oldClaude === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = oldClaude;
  if (oldClaudeCode === undefined) delete process.env.CLAUDE_CODE_TEST; else process.env.CLAUDE_CODE_TEST = oldClaudeCode;
});

test("MCP initialize and tools list over stdio", () => {
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n"
    + JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n"
    + JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "team_models", arguments: {} } }) + "\n";
  const result = spawnSync(process.execPath, [path.join(__dirname, "..", "bridge.cjs")], { input, encoding: "utf8", timeout: 5000, windowsHide: true, env: Object.assign({}, process.env, { AGENT_TEAM_CONFIG: setup.configFile }) });
  const rows = result.stdout.trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows[0].result.serverInfo.name, "agent-team");
  const names = rows[1].result.tools.map((item) => item.name);
  assert.deepEqual(names, ["team_dispatch", "team_status", "team_result", "team_apply", "team_review", "team_models"]);
  const dispatchSchema = rows[1].result.tools[0].inputSchema;
  assert.equal(dispatchSchema.properties.model.enum.includes("hidden"), false);
  const models = rows[2].result.structuredContent;
  assert.equal(models.models.hidden, undefined);
  assert.equal(models.defaults.labor, "worker");
});

test("queue: queued labor task occupies write_domain", () => {
  const id = store.createTask({ goal: "q", acceptance: "q", role: "labor", model: "worker", workdir: root, write_domain: ["queued.js"] });
  assert.equal(store.readTask(id).status.status, "queued");
  assert.throws(() => bridge.checkOverlap({ goal: "q2", acceptance: "q2", role: "labor", workdir: root, write_domain: ["queued.js"] }), /overlaps/);
});

test("store taskDir rejects traversal ids", () => {
  assert.throws(() => store.taskDir(".."), /invalid task id/);
  assert.throws(() => store.taskDir("../evil"), /invalid task id/);
  assert.throws(() => store.taskDir("t-20300101-000000-0000/../evil"), /invalid task id/);
});

test("buildPrompt read-only role asks for final reply, not result.md", () => {
  const card = { goal: "g", acceptance: "a", role: "member", model: "alpha", workdir: root };
  const id = store.createTask(card);
  fs.writeFileSync(path.join(store.taskDir(id), "ws", "PATHMAP.json"), "{}\n", "utf8");
  const prompt = runner.buildPrompt(card, id);
  assert.match(prompt, /最终回复/);
  assert.match(prompt, /不要写文件/);
  assert.doesNotMatch(prompt, /写入 ws\/result\.md/);
  const laborCard = { goal: "g", acceptance: "a", role: "labor", model: "worker", workdir: root, write_domain: ["x.js"] };
  const laborId = store.createTask(laborCard);
  fs.writeFileSync(path.join(store.taskDir(laborId), "ws", "PATHMAP.json"), "{}\n", "utf8");
  assert.match(runner.buildPrompt(laborCard, laborId), /所有结果写入 ws\/result\.md/);
});

test("apply handles create, modify, delete and PATHMAP renaming", () => {
  const workdir = path.join(root, "apply-case-" + crypto.randomBytes(4).toString("hex"));
  fs.mkdirSync(workdir, { recursive: true });
  const oldA = "old-a\n";
  const oldB = "old-b\n";
  const oldCn = "old-cn\n";
  fs.writeFileSync(path.join(workdir, "a.txt"), oldA, "utf8");
  fs.writeFileSync(path.join(workdir, "b.txt"), oldB, "utf8");
  fs.writeFileSync(path.join(workdir, "中文.txt"), oldCn, "utf8");
  const id = store.createTask({ goal: "g", acceptance: "a", role: "labor", model: "worker", workdir, write_domain: ["a.txt", "b.txt", "中文.txt", "created.txt"] });
  const dir = store.taskDir(id);
  const ws = path.join(dir, "ws");
  fs.writeFileSync(path.join(ws, "a.txt"), "new-a\n", "utf8");
  fs.rmSync(path.join(ws, "b.txt"), { force: true });
  fs.writeFileSync(path.join(ws, "f001.txt"), "new-cn\n", "utf8");
  fs.writeFileSync(path.join(ws, "created.txt"), "created\n", "utf8");
  fs.writeFileSync(path.join(ws, "PATHMAP.json"), JSON.stringify({ "a.txt": "a.txt", "b.txt": "b.txt", "f001.txt": "中文.txt" }) + "\n", "utf8");
  store.updateStatus(id, {
    status: "done",
    changed_files: ["a.txt", "b.txt", "中文.txt", "created.txt"],
    original_hashes: { "a.txt": hashOf(oldA), "b.txt": hashOf(oldB), "中文.txt": hashOf(oldCn) },
    files: []
  });
  const result = bridge.apply({ task_id: id });
  assert.equal(result.applied, true);
  assert.equal(result.changed_files, 4);
  assert.equal(fs.readFileSync(path.join(workdir, "a.txt"), "utf8"), "new-a\n");
  assert.equal(fs.existsSync(path.join(workdir, "b.txt")), false);
  assert.equal(fs.readFileSync(path.join(workdir, "中文.txt"), "utf8"), "new-cn\n");
  assert.equal(fs.readFileSync(path.join(workdir, "created.txt"), "utf8"), "created\n");
  assert.equal(store.readTask(id).status.status, "applied");
  const ledger = fs.readFileSync(cfg.paths.ledger, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse).filter((item) => item.task_id === id && item.action === "apply").at(-1);
  assert.equal(ledger.changed_files, 4);
});

test("apply rejects new file outside write_domain", () => {
  const workdir = path.join(root, "apply-outside-" + crypto.randomBytes(4).toString("hex"));
  fs.mkdirSync(workdir, { recursive: true });
  const oldA = "old-a\n";
  fs.writeFileSync(path.join(workdir, "a.txt"), oldA, "utf8");
  const id = store.createTask({ goal: "g", acceptance: "a", role: "labor", model: "worker", workdir, write_domain: ["a.txt"] });
  const dir = store.taskDir(id);
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ws", "evil.txt"), "evil\n", "utf8");
  fs.writeFileSync(path.join(dir, "ws", "PATHMAP.json"), "{}\n", "utf8");
  store.updateStatus(id, { status: "done", changed_files: ["evil.txt"], original_hashes: { "a.txt": hashOf(oldA) }, files: [] });
  const result = bridge.apply({ task_id: id });
  assert.equal(result.applied, false);
  assert.deepEqual(result.outside, ["evil.txt"]);
  assert.equal(fs.existsSync(path.join(workdir, "evil.txt")), false);
  assert.equal(store.readTask(id).status.status, "done");
});

test("apply rolls back earlier files when a later copy fails", (t) => {
  if (process.platform !== "win32" && process.getuid && process.getuid() === 0) {
    t.skip("root ignores read-only file mode");
    return;
  }
  const workdir = path.join(root, "apply-rollback-" + crypto.randomBytes(4).toString("hex"));
  fs.mkdirSync(workdir, { recursive: true });
  const oldA = "orig-a\n";
  const oldB = "orig-b\n";
  fs.writeFileSync(path.join(workdir, "a.txt"), oldA, "utf8");
  fs.writeFileSync(path.join(workdir, "b.txt"), oldB, "utf8");
  fs.chmodSync(path.join(workdir, "b.txt"), 0o444);
  try {
    const id = store.createTask({ goal: "g", acceptance: "a", role: "labor", model: "worker", workdir, write_domain: ["a.txt", "b.txt"] });
    const dir = store.taskDir(id);
    fs.mkdirSync(path.join(dir, "ws"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ws", "a.txt"), "new-a\n", "utf8");
    fs.writeFileSync(path.join(dir, "ws", "b.txt"), "new-b\n", "utf8");
    fs.writeFileSync(path.join(dir, "ws", "PATHMAP.json"), "{}\n", "utf8");
    store.updateStatus(id, {
      status: "done",
      changed_files: ["a.txt", "b.txt"],
      original_hashes: { "a.txt": hashOf(oldA), "b.txt": hashOf(oldB) },
      files: []
    });
    const result = bridge.apply({ task_id: id });
    assert.equal(result.applied, false);
    assert.equal(result.rolled_back, true);
    assert.equal(fs.readFileSync(path.join(workdir, "a.txt"), "utf8"), oldA);
    assert.equal(fs.readFileSync(path.join(workdir, "b.txt"), "utf8"), oldB);
    assert.notEqual(store.readTask(id).status.status, "applied");
  } finally {
    fs.chmodSync(path.join(workdir, "b.txt"), 0o666);
  }
});


test("apply can write real result.md and PATHMAP.json source files", () => {
  const workdir = path.join(root, "reserved-source");
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(path.join(workdir, "result.md"), "old-result\n", "utf8");
  fs.writeFileSync(path.join(workdir, "PATHMAP.json"), "old-map\n", "utf8");
  const card = { goal: "g", acceptance: "a", role: "labor", model: "worker", workdir, write_domain: ["result.md", "PATHMAP.json"] };
  const id = store.createTask(card);
  runner.copyInputs(card, id);
  const taskDir = store.taskDir(id);
  const map = JSON.parse(fs.readFileSync(path.join(taskDir, "ws", "PATHMAP.json"), "utf8"));
  const resultWs = Object.entries(map).find(([, original]) => original === "result.md")[0];
  const mapWs = Object.entries(map).find(([, original]) => original === "PATHMAP.json")[0];
  fs.writeFileSync(path.join(taskDir, "ws", resultWs), "new-result\n", "utf8");
  fs.writeFileSync(path.join(taskDir, "ws", mapWs), "new-map\n", "utf8");
  store.updateStatus(id, { status: "done", changed_files: ["result.md", "PATHMAP.json"] });
  const applied = bridge.apply({ task_id: id });
  assert.equal(applied.applied, true);
  assert.equal(fs.readFileSync(path.join(workdir, "result.md"), "utf8"), "new-result\n");
  assert.equal(fs.readFileSync(path.join(workdir, "PATHMAP.json"), "utf8"), "new-map\n");
});

test("cli apply rejects a tampered task PATHMAP", async () => {
  const workdir = path.join(root, "tampered-pathmap");
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(path.join(workdir, "target.txt"), "original\n", "utf8");
  const card = { goal: "g", acceptance: "a", role: "member", model: "executor", workdir, write_domain: ["target.txt"] };
  const id = store.createTask(card);
  runner.copyInputs(card, id);
  const taskDir = store.taskDir(id);
  fs.writeFileSync(path.join(taskDir, "ws", "target.txt"), "changed\n", "utf8");
  fs.appendFileSync(path.join(taskDir, "ws", "PATHMAP.json"), "tampered\n", "utf8");
  store.updateStatus(id, { status: "done", changed_files: ["target.txt"] });
  const applied = bridge.apply({ task_id: id });
  assert.equal(applied.applied, false);
  assert.match(applied.error, /PATHMAP/);
  assert.equal(fs.readFileSync(path.join(workdir, "target.txt"), "utf8"), "original\n");
});
