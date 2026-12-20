const setup = require("./helpers/setup.cjs");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const channel = require("../claude-channel.cjs");

const originalSpawn = channel.spawnImpl;
const autoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lead-auto-test-"));
const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lead-session-test-"));
process.env.ELL_LEAD_AUTO_DIR = autoRoot;

function makeRes() {
  const listeners = new Map();
  return {
    statusCode: 0, headers: {}, chunks: [], ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = { ...headers }; },
    write(chunk) { this.chunks.push(String(chunk)); },
    end(chunk) { if (chunk != null) this.chunks.push(String(chunk)); this.ended = true; },
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); },
    emit(event, ...args) { for (const fn of listeners.get(event) || []) fn(...args); },
    text() { return this.chunks.join(""); },
  };
}

function assistant(text) {
  return { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
}
function emitLine(child, value) { child.stdout.emit("data", Buffer.from(JSON.stringify(value) + "\n")); }
function makePersistentChild(onUser) {
  const child = new EventEmitter();
  child.pid = 12000 + Math.floor(Math.random() * 1000);
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.lines = [];
  stdin.ended = false;
  stdin.write = (chunk) => {
    const text = String(chunk);
    stdin.lines.push(text);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const value = JSON.parse(line);
      if (value.type === "user") onUser(child, value.message.content, stdin.lines.length);
    }
    return true;
  };
  stdin.end = () => { stdin.ended = true; };
  child.stdin = stdin;
  child.userLines = () => stdin.lines.filter((line) => { try { return JSON.parse(line).type === "user"; } catch { return false; } });
  return child;
}
function opts(body, sessionFile, stream = false) {
  return { model: "opus", lead: true, protocol: "openai", stream, body, publicModel: "claude-opus-lead", sessionFile };
}
async function finishUser(child, sessionId, text) {
  emitLine(child, { type: "system", subtype: "init", session_id: sessionId });
  emitLine(child, assistant(text));
  emitLine(child, { type: "result", session_id: sessionId });
  await new Promise((resolve) => setImmediate(resolve));
}

after(() => {
  channel.spawnImpl = originalSpawn;
  for (const entry of channel.persistent.values()) entry.child.emit("close", 0);
  channel.persistent.clear();
  delete process.env.ELL_LEAD_AUTO_DIR;
  fs.rmSync(autoRoot, { recursive: true, force: true });
  fs.rmSync(sessionRoot, { recursive: true, force: true });
});

test("persistent lead reuses one child and writes two JSON user messages", async () => {
  const sessionFile = path.join(sessionRoot, "a.json");
  const body = { messages: [{ role: "system", content: "sys" }, { role: "user", content: "one" }] };
  const children = [];
  channel.spawnImpl = () => {
    const child = makePersistentChild((c, content, n) => finishUser(c, "sess-a", n === 1 ? "first" : "second"));
    children.push(child);
    return child;
  };
  const req = { headers: { "x-session-id": "same-a" } };
  const r1 = makeRes();
  await channel.runClaude(opts(body, sessionFile), req, r1);
  const r2 = makeRes();
  await channel.runClaude(opts({ messages: [{ role: "system", content: "sys" }, { role: "user", content: "one" }, { role: "assistant", content: "first" }, { role: "user", content: "two" }] }, sessionFile), req, r2);
  assert.equal(children.length, 1);
  assert.equal(children[0].userLines().length, 2);
  assert.match(r2.text(), /second/);
});

test("autonomous round is summarized on next request and persisted", async () => {
  const sessionFile = path.join(sessionRoot, "b.json");
  const body = { messages: [{ role: "user", content: "start" }] };
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c) => finishUser(c, "sess-b", "done")); return child; };
  const req = { headers: { "x-session-id": "same-b" } };
  await channel.runClaude(opts(body, sessionFile, true), req, makeRes());
  emitLine(child, assistant("自主推进文字"));
  emitLine(child, { type: "result", session_id: "sess-b" });
  await new Promise((resolve) => setImmediate(resolve));
  const response = makeRes();
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "done" }, { role: "user", content: "next" }] }, sessionFile, true), req, response);
  assert.match(response.text(), /你不在时我自动推进了 1 轮/);
  assert.match(response.text(), /自主推进文字/);
  const files = fs.readdirSync(autoRoot).filter((name) => name.includes("sess-b"));
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(path.join(autoRoot, files[0]), "utf8"), /自主推进文字/);
});

test("request arriving during autonomous round waits before writing user input", async () => {
  const sessionFile = path.join(sessionRoot, "c.json");
  const body = { messages: [{ role: "user", content: "start" }] };
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content, n) => { if (n === 1) finishUser(c, "sess-c", "done"); else finishUser(c, "sess-c", "after"); }); return child; };
  const req = { headers: { "x-session-id": "same-c" } };
  await channel.runClaude(opts(body, sessionFile, true), req, makeRes());
  emitLine(child, assistant("正在定时推进"));
  const response = makeRes();
  const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "done" }, { role: "user", content: "next" }] }, sessionFile, true), req, response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.userLines().length, 1);
  emitLine(child, { type: "result", session_id: "sess-c" });
  await pending;
  assert.equal(child.userLines().length, 2);
  assert.match(response.text(), /正在执行一轮定时推进/);
  assert.match(response.text(), /after/);
});

test("client close detaches the user round and keeps child running", async () => {
  const sessionFile = path.join(sessionRoot, "d.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content) => { if (String(content).includes("start")) finishUser(c, "wait-exit", "first"); }); return child; };
  const response = makeRes();
  const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "hang" }] }, sessionFile), { headers: { "x-session-id": "same-d" } }, response);
  await new Promise((resolve) => setImmediate(resolve));
  response.emit("close");
  await pending;
  const controls = child.stdin.lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  assert.equal(controls.some((value) => value.type === "control_request" && value.request.subtype === "interrupt"), false);
  assert.equal(child.killed, undefined);
});

test("exited persistent child is respawned with resume", async () => {
  const sessionFile = path.join(sessionRoot, "e.json");
  const req = { headers: { "x-session-id": "same-e" } };
  let count = 0;
  const spawns = [];
  channel.spawnImpl = (cmd, args) => {
    count += 1;
    const child = makePersistentChild((c) => finishUser(c, "sess-e", "reply-" + count));
    spawns.push({ args, child });
    return child;
  };
  const body1 = { messages: [{ role: "system", content: "sys" }, { role: "user", content: "one" }] };
  await channel.runClaude(opts(body1, sessionFile), req, makeRes());
  spawns[0].child.emit("close", 0);
  const body2 = { messages: [{ role: "system", content: "sys" }, { role: "user", content: "one" }, { role: "assistant", content: "reply-1" }, { role: "user", content: "two" }] };
  await channel.runClaude(opts(body2, sessionFile), req, makeRes());
  const i = spawns[1].args.indexOf("--resume");
  assert.ok(i > 0);
  assert.equal(spawns[1].args[i + 1], "sess-e");
});

test("non-lead still ends stdin after one request", async () => {
  let child;
  channel.spawnImpl = () => {
    child = makePersistentChild((c) => {});
    child.stdin.write = (chunk) => { child.stdin.lines.push(String(chunk)); return true; };
    child.stdin.end = () => {
      child.stdin.ended = true;
      finishChildOnce(child);
    };
    return child;
  };
  function finishChildOnce(c) {
    emitLine(c, assistant("sonnet"));
    c.emit("close", 0);
  }
  const response = makeRes();
  await channel.runClaude({ model: "sonnet", lead: false, protocol: "openai", stream: false, body: { messages: [{ role: "user", content: "one" }] }, publicModel: "claude-sonnet-local", sessionFile: path.join(sessionRoot, "f.json") }, {}, response);
  assert.equal(child.stdin.ended, true);
  assert.match(response.text(), /sonnet/);
});

test("no client session id reuses the stable first-user child on the next historical turn", async () => {
  const sessionFile = path.join(sessionRoot, "stable-no-id.json");
  const spawns = [];
  channel.spawnImpl = () => {
    const child = makePersistentChild((c, content, n) => finishUser(c, "stable-no-id", n === 1 ? "reply-one" : "reply-two"));
    spawns.push(child);
    return child;
  };
  const first = { messages: [{ role: "user", content: "首条问题" }] };
  const r1 = makeRes();
  await channel.runClaude(opts(first, sessionFile), {}, r1);
  const second = { messages: [{ role: "user", content: "首条问题" }, { role: "assistant", content: "reply-one" }, { role: "user", content: "第二条问题" }] };
  const r2 = makeRes();
  await channel.runClaude(opts(second, sessionFile), {}, r2);
  assert.equal(spawns.length, 1);
  const lines = spawns[0].userLines().map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.match(lines[0].uuid, /^[0-9a-f-]{36}$/);
  assert.match(lines[1].uuid, /^[0-9a-f-]{36}$/);
  assert.notEqual(lines[0].uuid, lines[1].uuid);
  assert.match(r2.text(), /reply-two/);
});

test("edited or rolled back assistant history rebuilds the persistent child", async () => {
  const sessionFile = path.join(sessionRoot, "history-rebuild.json");
  const spawns = [];
  channel.spawnImpl = (cmd, args) => {
    const child = makePersistentChild((c, content, n) => finishUser(c, "history-" + spawns.length, "answer-" + spawns.length));
    spawns.push({ child, args });
    return child;
  };
  const req = { headers: { "x-session-id": "history-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "问题" }] }, sessionFile), req, makeRes());
  const edited = { messages: [{ role: "user", content: "问题" }, { role: "assistant", content: "被编辑的旧答复" }, { role: "user", content: "追问" }] };
  await channel.runClaude(opts(edited, sessionFile), req, makeRes());
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].args.includes("--resume"), true);
});

test("waiting user receives autonomous text once in the preface", async () => {
  const sessionFile = path.join(sessionRoot, "wait-no-duplicate.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content, n) => finishUser(c, "wait-once", n === 1 ? "first" : "user-after-auto")); return child; };
  const req = { headers: { "x-session-id": "wait-once-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile, true), req, makeRes());
  emitLine(child, assistant("自主文字"));
  const response = makeRes();
  const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "first" }, { role: "user", content: "next" }] }, sessionFile, true), req, response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((response.text().match(/自主文字/g) || []).length, 0);
  emitLine(child, { type: "result", session_id: "wait-once" });
  await pending;
  assert.equal((response.text().match(/自主文字/g) || []).length, 1);
});

test("closing a waiting request does not interrupt an autonomous round", async () => {
  const sessionFile = path.join(sessionRoot, "wait-close-auto.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content, n) => finishUser(c, "wait-close", "done")); return child; };
  const req = { headers: { "x-session-id": "wait-close-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile), req, makeRes());
  emitLine(child, assistant("auto"));
  const waiting = makeRes();
  const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "done" }, { role: "user", content: "wait" }] }, sessionFile), req, waiting);
  await new Promise((resolve) => setImmediate(resolve));
  waiting.emit("close");
  await pending;
  const controls = child.stdin.lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  assert.equal(controls.some((value) => value.type === "control_request"), false);
  emitLine(child, { type: "result", session_id: "wait-close" });
});

test("after an interrupted round the next user round can finish", async () => {
  const sessionFile = path.join(sessionRoot, "interrupt-next.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content) => { if (content === "next") finishUser(c, "interrupt-next", "recovered"); }); return child; };
  const req = { headers: { "x-session-id": "interrupt-next-key" } };
  const firstResponse = makeRes();
  const first = channel.runClaude(opts({ messages: [{ role: "user", content: "hang" }] }, sessionFile), req, firstResponse);
  await new Promise((resolve) => setImmediate(resolve));
  firstResponse.emit("close");
  await first;
  emitLine(child, { type: "result", session_id: "interrupt-next" });
  const next = makeRes();
  const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "next" }] }, sessionFile), req, next);
  await pending;
  assert.match(next.text(), /recovered/);
});

test("process exit while a request waits fails the waiting request", async () => {
  const sessionFile = path.join(sessionRoot, "wait-exit.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content) => { if (String(content).includes("start")) finishUser(c, "wait-exit", "first"); }); return child; };
  const req = { headers: { "x-session-id": "wait-exit-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile), req, makeRes());
  emitLine(child, assistant("auto"));
  const waiting = makeRes();
  const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "first" }, { role: "user", content: "wait" }] }, sessionFile), req, waiting);
  await new Promise((resolve) => setImmediate(resolve));
  child.emit("close", 1);
  await pending;
  assert.equal(waiting.statusCode, 502);
  assert.match(waiting.text(), /Claude/);
});

test("persistent stdin EPIPE is contained by the stdin error listener", async () => {
  const sessionFile = path.join(sessionRoot, "stdin-epipe.json");
  channel.spawnImpl = () => {
    const child = makePersistentChild(() => {});
    child.stdin.write = () => { throw Object.assign(new Error("EPIPE"), { code: "EPIPE" }); };
    return child;
  };
  const response = makeRes();
  await channel.runClaude(opts({ messages: [{ role: "user", content: "epipe" }] }, sessionFile), { headers: { "x-session-id": "epipe-key" } }, response);
  assert.equal(response.statusCode, 502);
  assert.match(response.text(), /stdin/);
});

test("autonomous buffer keeps only the five most recent rounds", async () => {
  const sessionFile = path.join(sessionRoot, "auto-cap.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content, n) => finishUser(c, "auto-cap", n === 1 ? "first" : "after")); return child; };
  const req = { headers: { "x-session-id": "auto-cap-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile), req, makeRes());
  for (let i = 1; i <= 6; i++) {
    emitLine(child, assistant("auto-round-" + i));
    emitLine(child, { type: "result", session_id: "auto-cap" });
    await new Promise((resolve) => setImmediate(resolve));
  }
  const listed = channel.listPersistent().find((item) => item.sessionId === "auto-cap");
  assert.equal(listed.autoBuffer, 5);
  const response = makeRes();
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "first" }, { role: "user", content: "next" }] }, sessionFile), req, response);
  assert.match(response.text(), /自动推进了 6 轮/);
  assert.equal((response.text().match(/auto-round-/g) || []).length, 5);
});

test("second waiter is rejected and does not replace the first waiter", async () => {
  const sessionFile = path.join(sessionRoot, "waiter-429.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content, n) => { if (n === 1) finishUser(c, "waiter-429", "done"); }); return child; };
  const req = { headers: { "x-session-id": "waiter-429-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile), req, makeRes());
  emitLine(child, assistant("auto"));
  const first = makeRes();
  const firstPending = channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "done" }, { role: "user", content: "one" }] }, sessionFile), req, first);
  await new Promise((resolve) => setImmediate(resolve));
  const second = makeRes();
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "done" }, { role: "user", content: "two" }] }, sessionFile), req, second);
  assert.equal(second.statusCode, 429);
  assert.match(second.text(), /rate_limit_error|429/);
  emitLine(child, { type: "result", session_id: "waiter-429" });
  emitLine(child, assistant("one-reply"));
  emitLine(child, { type: "result", session_id: "waiter-429" });
  await firstPending;
  assert.match(first.text(), /one-reply/);
});

test("busy idle reap uses a fixed retry delay and does not spin", async () => {
  const oldReap = process.env.ELL_CLAUDE_IDLE_REAP_MS;
  process.env.ELL_CLAUDE_IDLE_REAP_MS = "5";
  try {
    const sessionFile = path.join(sessionRoot, "busy-reap.json");
    let child;
    channel.spawnImpl = () => { child = makePersistentChild(() => {}); return child; };
    const response = makeRes();
    const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "busy" }] }, sessionFile), { headers: { "x-session-id": "busy-reap-key" } }, response);
    await new Promise((resolve) => setImmediate(resolve));
    const entry = Array.from(channel.persistent.values()).find((value) => value.clientSessionId === "busy-reap-key");
    entry.lastUserAt = Date.now() - 100000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(entry.exited, false);
    response.emit("close");
    await pending;
  } finally {
    if (oldReap === undefined) delete process.env.ELL_CLAUDE_IDLE_REAP_MS; else process.env.ELL_CLAUDE_IDLE_REAP_MS = oldReap;
  }
});

test("system and rate limit lines do not create autonomous busy state", async () => {
  const sessionFile = path.join(sessionRoot, "stray-lines.json");
  let child;
  channel.spawnImpl = () => { child = makePersistentChild((c, content, n) => { if (n === 1) finishUser(c, "stray-lines", "done"); }); return child; };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile), { headers: { "x-session-id": "stray-lines-key" } }, makeRes());
  emitLine(child, { type: "system", subtype: "rate_limit" });
  const entry = Array.from(channel.persistent.values()).find((value) => value.clientSessionId === "stray-lines-key");
  assert.equal(entry.busy, false);
});

test("rebuild closes stdin before spawning the replacement", async () => {
  const sessionFile = path.join(sessionRoot, "rebuild-order.json");
  let oldChild; let observedClosed = false; let count = 0;
  channel.spawnImpl = () => {
    count += 1;
    if (count === 1) {
      oldChild = makePersistentChild((c) => finishUser(c, "rebuild-order", "old"));
      const end = oldChild.stdin.end;
      oldChild.stdin.end = () => { end(); observedClosed = true; };
      return oldChild;
    }
    assert.equal(observedClosed, true);
    const replacement = makePersistentChild((c) => finishUser(c, "rebuild-order", "new"));
    return replacement;
  };
  const req = { headers: { "x-session-id": "rebuild-order-key" } };
  await channel.runClaude(opts({ messages: [{ role: "user", content: "one" }] }, sessionFile), req, makeRes());
  const response = makeRes();
  await channel.runClaude(opts({ messages: [{ role: "user", content: "one" }, { role: "assistant", content: "edited" }, { role: "user", content: "two" }] }, sessionFile), req, response);
  assert.match(response.text(), /new/);
});

test("same stable key with an unvalidated busy entry creates a suffixed entry", async () => {
  const sessionFile = path.join(sessionRoot, "collision.json");
  const children = [];
  channel.spawnImpl = () => { const child = makePersistentChild((c, content) => { if (content.includes("second")) finishUser(c, "collision-" + children.length, "ok"); }); children.push(child); return child; };
  const body = { system: "same system", messages: [{ role: "user", content: "你好" }] };
  const first = channel.runClaude(opts(body, sessionFile), {}, makeRes());
  await new Promise((resolve) => setImmediate(resolve));
  const second = makeRes();
  await channel.runClaude(opts({ system: "same system", messages: [{ role: "user", content: "你好" }, { role: "user", content: "second" }] }, sessionFile), {}, second);
  assert.equal(children.length, 2);
  emitLine(children[0], assistant("first"));
  emitLine(children[0], { type: "result", session_id: "collision-0" });
  await first;
});

test("request timeout detaches user round and buffers its background result", async () => {
  const old = process.env.ELL_CLAUDE_TIMEOUT_MS;
  process.env.ELL_CLAUDE_TIMEOUT_MS = "20";
  try {
    const sessionFile = path.join(sessionRoot, "background-timeout.json");
    let child;
    channel.spawnImpl = () => { child = makePersistentChild(() => {}); return child; };
    const response = makeRes();
    await channel.runClaude(opts({ messages: [{ role: "user", content: "long" }] }, sessionFile), { headers: { "x-session-id": "background-timeout" } }, response);
    assert.match(response.text(), /后台继续做完/);
    emitLine(child, assistant("后台完成"));
    emitLine(child, { type: "result", session_id: "background-timeout" });
    await new Promise((resolve) => setImmediate(resolve));
    const listed = channel.listPersistent().find((item) => item.autoBuffer >= 1);
    assert.ok(listed && listed.autoBuffer >= 1);
  } finally {
    if (old === undefined) delete process.env.ELL_CLAUDE_TIMEOUT_MS; else process.env.ELL_CLAUDE_TIMEOUT_MS = old;
  }
});

test("new user interrupts a detached round before writing the new message", async () => {
  const sessionFile = path.join(sessionRoot, "detached-interrupt.json");
  let child;
  channel.spawnImpl = () => {
    child = makePersistentChild((c, content) => { if (String(content).includes("next")) finishUser(c, "detached-interrupt", "new answer"); });
    return child;
  };
  const req = { headers: { "x-session-id": "detached-interrupt-key" } };
  const firstResponse = makeRes();
  const first = channel.runClaude(opts({ messages: [{ role: "user", content: "hang" }] }, sessionFile), req, firstResponse);
  await new Promise((resolve) => setImmediate(resolve));
  firstResponse.emit("close");
  await first;
  const secondResponse = makeRes();
  const second = channel.runClaude(opts({ messages: [{ role: "user", content: "next" }] }, sessionFile), req, secondResponse);
  await new Promise((resolve) => setImmediate(resolve));
  const controls = child.stdin.lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  assert.ok(controls.some((value) => value.type === "control_request" && value.request.subtype === "interrupt"));
  emitLine(child, { type: "result", session_id: "detached-interrupt" });
  await second;
  assert.match(secondResponse.text(), /new answer/);
});

test("stall guard interrupts and injects the system continuation message", async () => {
  const oldStall = process.env.ELL_CLAUDE_STALL_MS;
  process.env.ELL_CLAUDE_STALL_MS = "20";
  try {
    const sessionFile = path.join(sessionRoot, "stall.json");
    let child;
    channel.spawnImpl = () => {
      child = makePersistentChild((c, content) => {
        if (content.includes("[系统] 上一步超过")) finishUser(c, "stall-session", "继续完成");
        else if (content.type === "control_request") emitLine(c, { type: "result", session_id: "stall-session" });
      });
      const oldWrite = child.stdin.write;
      child.stdin.write = (chunk) => {
        const text = String(chunk); child.stdin.lines.push(text);
        for (const line of text.split("\n")) if (line.trim()) { const value = JSON.parse(line); if (value.type === "control_request") setImmediate(() => emitLine(child, { type: "result", session_id: "stall-session" })); }
        return true;
      };
      return child;
    };
    const response = makeRes();
    await channel.runClaude(opts({ messages: [{ role: "user", content: "stall" }] }, sessionFile), { headers: { "x-session-id": "stall-key" } }, response);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const values = child.userLines().map((line) => JSON.parse(line));
    assert.ok(values.some((value) => String(value.message && value.message.content).includes("[系统] 上一步超过")));
  } finally {
    if (oldStall === undefined) delete process.env.ELL_CLAUDE_STALL_MS; else process.env.ELL_CLAUDE_STALL_MS = oldStall;
  }
});

test("revivePersistent restores a recent session only when timers are valid", async () => {
  const oldState = process.env.ELL_PERSISTENT_FILE;
  const oldTimers = process.env.ELL_TIMERS_FILE;
  const stateFile = path.join(sessionRoot, "persistent.json");
  const timersFile = path.join(sessionRoot, "timers.md");
  process.env.ELL_PERSISTENT_FILE = stateFile;
  process.env.ELL_TIMERS_FILE = timersFile;
  try {
    fs.writeFileSync(timersFile, "next: 2099-01-01 00:00\n", "utf8");
    fs.writeFileSync(stateFile, JSON.stringify([{ fingerprint: "revive-key", sessionId: "revive-session", lastMessageCount: 1, lastReplyText: "old", lastUserAt: Date.now(), model: "opus", workdir: setup.workspace, sessionFile: path.join(sessionRoot, "revive-map.json"), options: { model: "opus", lead: true, protocol: "openai", stream: false, publicModel: "opus" } }]), "utf8");
    let child;
    channel.spawnImpl = () => { child = makePersistentChild(() => {}); return child; };
    const revived = channel.revivePersistent();
    assert.deepEqual(revived, ["revive-key"]);
    assert.match(child.userLines().join("\n"), /进程意外退出已恢复/);
  } finally {
    if (oldState === undefined) delete process.env.ELL_PERSISTENT_FILE; else process.env.ELL_PERSISTENT_FILE = oldState;
    if (oldTimers === undefined) delete process.env.ELL_TIMERS_FILE; else process.env.ELL_TIMERS_FILE = oldTimers;
  }
});

test("unexpected exit schedules a bounded resume recovery", async () => {
  const oldDelay = process.env.ELL_CLAUDE_RECOVERY_DELAY_MS;
  process.env.ELL_CLAUDE_RECOVERY_DELAY_MS = "10";
  try {
    const sessionFile = path.join(sessionRoot, "unexpected-recovery.json");
    const spawns = [];
    channel.spawnImpl = (cmd, args) => {
      const child = makePersistentChild((c, content, n) => { if (n === 1) finishUser(c, "unexpected-session", "done"); });
      spawns.push({ child, args });
      return child;
    };
    const req = { headers: { "x-session-id": "unexpected-recovery-key" } };
    await channel.runClaude(opts({ messages: [{ role: "user", content: "first" }] }, sessionFile), req, makeRes());
    spawns[0].child.emit("close", 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(spawns.length, 2);
    assert.ok(spawns[1].args.includes("--resume"));
    assert.match(spawns[1].child.userLines().join("\n"), /CronList/);
  } finally {
    if (oldDelay === undefined) delete process.env.ELL_CLAUDE_RECOVERY_DELAY_MS; else process.env.ELL_CLAUDE_RECOVERY_DELAY_MS = oldDelay;
  }
});

test("cron output grace window lets an autonomous line claim the round before user input", async () => {
  const oldWindow = process.env.ELL_CLAUDE_CRON_WINDOW_MS;
  process.env.ELL_CLAUDE_CRON_WINDOW_MS = "30";
  try {
    const sessionFile = path.join(sessionRoot, "cron-window.json");
    let child;
    let userCount = 0;
    channel.spawnImpl = () => {
      child = makePersistentChild((c, content, n) => { userCount = n; if (n === 1) finishUser(c, "cron-window", "first"); else finishUser(c, "cron-window", "after"); });
      return child;
    };
    const req = { headers: { "x-session-id": "cron-window-key" } };
    await channel.runClaude(opts({ messages: [{ role: "user", content: "start" }] }, sessionFile), req, makeRes());
    const entry = Array.from(channel.persistent.values()).find((value) => value.clientSessionId === "cron-window-key");
    entry.cronPending = true;
    const response = makeRes();
    const pending = channel.runClaude(opts({ messages: [{ role: "user", content: "start" }, { role: "assistant", content: "first" }, { role: "user", content: "next" }] }, sessionFile), req, response);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(child.userLines().length, 1);
    emitLine(child, assistant("cron output"));
    emitLine(child, { type: "result", session_id: "cron-window" });
    await pending;
    assert.equal(userCount, 2);
    assert.match(response.text(), /after/);
  } finally {
    if (oldWindow === undefined) delete process.env.ELL_CLAUDE_CRON_WINDOW_MS; else process.env.ELL_CLAUDE_CRON_WINDOW_MS = oldWindow;
  }
});


test("persistent preface consumes an interrupt notice when there is no auto buffer", () => {
  const entry = { interruptNotice: "once", autoBuffer: [], autoDropped: 0 };
  const chunks = [];
  channel.persistentPreface(entry, { emitText: (text) => chunks.push(text) });
  assert.equal(entry.interruptNotice, "");
  assert.equal(chunks.length, 1);
  channel.persistentPreface(entry, { emitText: (text) => chunks.push(text) });
  assert.equal(chunks.length, 1);
});

test("public persistent matching requires a client session id", async () => {
  const cfg = require("../lib/store.cjs").config.router;
  const old = cfg.persistent_require_client_session;
  cfg.persistent_require_client_session = true;
  const sessionFile = path.join(sessionRoot, "requires-client.json");
  const children = [];
  channel.spawnImpl = () => {
    const child = makePersistentChild((c, content, n) => finishUser(c, "requires-" + children.length, "reply-" + n));
    children.push(child);
    return child;
  };
  try {
    const first = { messages: [{ role: "user", content: "same" }] };
    await channel.runClaude(opts(first, sessionFile), {}, makeRes());
    const second = { messages: [{ role: "user", content: "same" }, { role: "assistant", content: "reply-1" }, { role: "user", content: "next" }] };
    await channel.runClaude(opts(second, sessionFile), {}, makeRes());
    assert.equal(children.length, 2);
  } finally {
    cfg.persistent_require_client_session = old;
  }
});

test("revivePersistent is disabled with persistent_lead false", () => {
  const cfg = require("../lib/store.cjs").config.router;
  const old = cfg.persistent_lead;
  cfg.persistent_lead = false;
  try { assert.deepEqual(channel.revivePersistent(), []); }
  finally { cfg.persistent_lead = old; }
});
