// cli_model：带 cli_model 的模型改由配置里的命令行执行器在任务副本里真实执行，可改文件，team_apply 写回。
const setup = require("./helpers/setup.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const store = require("../lib/store.cjs");
const runner = require("../runner.cjs");
const bridge = require("../bridge.cjs");

const root = path.join(setup.workspace, "cli-exec");
fs.mkdirSync(root, { recursive: true });

function makeWorkdir(name) {
  const workdir = path.join(root, name);
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(path.join(workdir, "target.txt"), "original\n", "utf8");
  return workdir;
}

function installFakeCli(body) {
  fs.writeFileSync(setup.fakeCli, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "let input = '';",
    "process.stdin.on('data', (d) => { input += d; });",
    "process.stdin.on('end', () => {",
    body,
    "});"
  ].join("\n"), "utf8");
}

const EDIT_AND_REPORT = [
  "fs.writeFileSync(path.join(process.cwd(), 'target.txt'), 'from-cli\\n', 'utf8');",
  "fs.writeFileSync(path.join(process.cwd(), 'result.md'), 'command: fake-cli\\nmodel: ' + process.argv[process.argv.indexOf('--model') + 1] + '\\npreface: ' + input.startsWith('test preface') + '\\n', 'utf8');",
  "process.stdout.write(JSON.stringify([{ type: 'result', result: 'fake done', is_error: false }]) + '\\n');"
].join("\n");

test("parseCliOutput takes the last result element", () => {
  const out = JSON.stringify([
    { type: "system" },
    { type: "result", result: "old" },
    { type: "result", result: "done", is_error: false, total_cost_usd: 0.12, usage: { cache_read_input_tokens: 5, cache_creation_input_tokens: 7 } }
  ]);
  assert.deepStrictEqual(runner.parseCliOutput(out), { text: "done", cost: 0.12, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 });
  assert.throws(() => runner.parseCliOutput(JSON.stringify([{ type: "result", is_error: true, result: "boom" }])), /cli error: boom/);
  assert.throws(() => runner.parseCliOutput("not json"));
  assert.throws(() => runner.parseCliOutput(JSON.stringify([{ type: "system" }])));
});

test("a cli_model member edits files in the copy and team_apply writes them back", async () => {
  installFakeCli(EDIT_AND_REPORT);
  const workdir = makeWorkdir("apply");
  const id = store.createTask({ goal: "edit", acceptance: "changed", role: "member", model: "executor", workdir, write_domain: ["target.txt"] });
  await runner.execute(id);
  const task = store.readTask(id);
  assert.equal(task.status.status, "done");
  assert.deepEqual(task.status.changed_files, ["target.txt"]);
  assert.match(task.result, /command: fake-cli/);
  assert.match(task.result, /model: test-exec-model/);
  assert.match(task.result, /preface: true/);
  assert.equal(fs.readFileSync(path.join(workdir, "target.txt"), "utf8"), "original\n");
  const applied = bridge.apply({ task_id: id });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.applied_files, ["target.txt"]);
  assert.equal(fs.readFileSync(path.join(workdir, "target.txt"), "utf8"), "from-cli\n");
});

test("team_apply rejects an external change using the original hashes", async () => {
  installFakeCli(EDIT_AND_REPORT);
  const workdir = makeWorkdir("conflict");
  const id = store.createTask({ goal: "edit", acceptance: "changed", role: "member", model: "executor", workdir, write_domain: ["target.txt"] });
  await runner.execute(id);
  fs.writeFileSync(path.join(workdir, "target.txt"), "external\n", "utf8");
  const result = bridge.apply({ task_id: id });
  assert.equal(result.applied, false);
  assert.deepEqual(result.conflicts, ["target.txt"]);
  assert.equal(store.readTask(id).status.status, "done");
});

test("a failing cli reports failure instead of falling back to chat", async () => {
  installFakeCli("process.stderr.write('boom'); process.exit(3);");
  const workdir = makeWorkdir("fail");
  const cfg = store.config;
  cfg.fallback.executor = "alpha";
  const id = store.createTask({ goal: "edit", acceptance: "changed", role: "think", model: "executor", workdir });
  try {
    await runner.execute(id);
  } finally {
    delete cfg.fallback.executor;
  }
  const status = store.readTask(id).status;
  assert.equal(status.status, "failed");
  assert.match(status.error, /cli exit 3/);
});

test("prompts: cli_model members are executors, other members stay read-only", () => {
  const workdir = makeWorkdir("prompt");
  const exec = { goal: "g", acceptance: "a", role: "member", model: "executor", workdir, write_domain: ["target.txt"] };
  const readonly = { goal: "g", acceptance: "a", role: "member", model: "alpha", workdir };
  const idExec = store.createTask(exec);
  runner.copyInputs(exec, idExec);
  assert.match(runner.buildPrompt(exec, idExec), /命令行执行角色/);
  const idRead = store.createTask(readonly);
  runner.copyInputs(readonly, idRead);
  const prompt = runner.buildPrompt(readonly, idRead);
  assert.match(prompt, /只读角色/);
  assert.match(prompt, /禁止修改任何文件/);
  const wsFile = path.join(store.taskDir(idRead), "ws", "target.txt");
  fs.writeFileSync(wsFile, "attempted\n", "utf8");
  runner.restoreReadOnly(idRead);
  assert.equal(fs.readFileSync(wsFile, "utf8"), "original\n");
});

test("a cli_model without backends.cli.command fails clearly", async () => {
  const cfg = store.config;
  const saved = cfg.backends.cli.command;
  cfg.backends.cli.command = "";
  const workdir = makeWorkdir("nocmd");
  const id = store.createTask({ goal: "g", acceptance: "a longer acceptance", role: "member", model: "executor", workdir });
  try {
    await runner.execute(id);
  } finally {
    cfg.backends.cli.command = saved;
  }
  assert.match(store.readTask(id).status.error, /backends\.cli\.command not configured/);
});


test("runProcess keeps large JSON output and split UTF-8 intact", async () => {
  const script = "process.stdout.write(JSON.stringify({text: '?'.repeat(1800000)}))";
  const result = await runner.runProcess(process.execPath, ["-e", script], { cwd: setup.workspace }, 10000);
  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.out);
  assert.equal(parsed.text.length, 1800000);
  assert.equal(parsed.text[0], "?");
});

test("runner sanitizes CLI errors before writing task files and ledger", async () => {
  installFakeCli("process.stderr.write('Bearer sk-secret1234567890'); process.exit(3);");
  const workdir = makeWorkdir("scrub-cli");
  const id = store.createTask({ goal: "edit", acceptance: "changed", role: "think", model: "executor", workdir });
  await runner.execute(id);
  const task = store.readTask(id);
  const disk = [task.status.error, task.status.primary_error, fs.readFileSync(path.join(task.dir, "log.txt"), "utf8")].join("\n");
  assert.equal(disk.includes("sk-secret1234567890"), false);
  const ledger = fs.readFileSync(store.LEDGER, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse).filter((item) => item.task_id === id);
  assert.equal(ledger.some((item) => JSON.stringify(item).includes("sk-secret1234567890")), false);
});

test("cli_model without write_domain remains read-only", async () => {
  installFakeCli(EDIT_AND_REPORT);
  const workdir = makeWorkdir("readonly-cli");
  const id = store.createTask({ goal: "edit", acceptance: "changed", role: "member", model: "executor", workdir });
  await runner.execute(id);
  assert.deepEqual(store.readTask(id).status.changed_files, []);
  assert.equal(fs.readFileSync(path.join(workdir, "target.txt"), "utf8"), "original\n");
});
