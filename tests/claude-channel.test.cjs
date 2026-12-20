const setup = require("./helpers/setup.cjs");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const channel = require("../claude-channel.cjs");

const originalSpawn = channel.spawnImpl;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-channel-test-"));
// 工作区里的两个真实目录，供 system 文本里的路径解析用。
const projectDir = path.join(setup.workspace, "project");
const testsDir = path.join(projectDir, "tests");
fs.mkdirSync(testsDir, { recursive: true });

after(() => {
  channel.spawnImpl = originalSpawn;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// 构造测试用假响应对象。
function makeRes() {
  const listeners = new Map();
  const res = {
    statusCode: 0,
    headers: {},
    chunks: [],
    ended: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = Object.assign({}, headers);
      return this;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk != null) this.chunks.push(String(chunk));
      this.ended = true;
      return this;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return this;
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
      return true;
    },
    text() {
      return this.chunks.join("");
    },
    json() {
      return JSON.parse(this.text());
    },
  };
  return res;
}

// 构造测试用假子进程。
function makeChild(options = {}) {
  const pid = options.pid || 4242;
  const script = options.script || null;
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.chunks = [];
  stdin.ended = false;
  const onWrite = options.onWrite || null;
  stdin.write = (chunk) => {
    stdin.chunks.push(String(chunk));
    if (onWrite) onWrite(child, stdin, String(chunk));
    return true;
  };
  stdin.end = (chunk) => {
    if (chunk != null) stdin.write(chunk);
    stdin.ended = true;
    if (script) script(child, stdin);
  };
  child.stdin = stdin;
  child.stdinText = () => stdin.chunks.join("");
  return child;
}

// 让假子进程输出若干 stream-json 行后结束。
function finishChild(child, lines, code = 0) {
  for (const line of lines) {
    const text = typeof line === "string" ? line : JSON.stringify(line);
    child.stdout.emit("data", Buffer.from(text + "\n"));
  }
  child.emit("close", code, null);
}

// 替换 spawnImpl 执行测试并在结束后恢复。
async function withSpawn(fake, fn) {
  channel.spawnImpl = fake;
  try {
    return await fn();
  } finally {
    channel.spawnImpl = originalSpawn;
  }
}

// 解析 Anthropic SSE 文本为事件数组。
function parseSse(text) {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      let event = null;
      let data = null;
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data = JSON.parse(line.slice(6));
      }
      return { event, data };
    });
}

// 计算指纹与解析请求体字段的测试。
test("fingerprint uses client session id first or hash of messages excluding last user", () => {
  const sys = "S".repeat(2100) + "TAIL";
  const user = "U".repeat(2100) + "END";
  const expected = crypto.createHash("sha1").update("sonnet" + sys.slice(0, 2000) + user.slice(0, 2000), "utf8").digest("hex");
  assert.equal(channel.computeFingerprint("sonnet", sys, user), expected);
  const firstTurn = { messages: [{ role: "system", content: "sys" }, { role: "user", content: "继续" }] };
  const secondTurn = {
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "继续" },
      { role: "assistant", content: "好" },
      { role: "user", content: "下一步" },
    ],
  };
  assert.notEqual(channel.fingerprintForRequest("sonnet", firstTurn), channel.fingerprintForRequest("sonnet", secondTurn));
  assert.equal(channel.fingerprintForRequest("sonnet", firstTurn), channel.fingerprintForRequest("sonnet", { messages: [{ role: "system", content: "sys" }, { role: "user", content: "别的问题" }] }));
  const req = { headers: { "x-session-id": "hdr-1", session_id: "hdr-2", "x-conversation-id": "hdr-3" } };
  assert.equal(channel.extractClientSessionId(req, { session_id: "body-1" }), "hdr-1");
  assert.equal(channel.extractClientSessionId({ headers: { session_id: "hdr-2", "x-conversation-id": "hdr-3" } }, {}), "hdr-2");
  assert.equal(channel.extractClientSessionId({}, { session_id: "body-1", conversation_id: "body-2" }), "body-1");
  assert.equal(channel.extractClientSessionId({}, { metadata: { user_id: "user-1" } }), "user-1");
  const withClient = channel.fingerprintForRequest("sonnet", firstTurn, req);
  assert.equal(withClient, channel.fingerprintForRequest("sonnet", secondTurn, req));
});

// 会话映射读写、原子写入与 7 天清理的测试。
test("session map round-trips atomically and prunes entries older than 7 days", () => {
  const file = path.join(tmpRoot, "sessions-map.json");
  const now = Date.now();
  const fresh = new Date(now - 2 * 86400000).toISOString();
  const stale = new Date(now - 8 * 86400000).toISOString();
  channel.saveSessions(file, {
    fresh: { session_id: "s-fresh", updated_at: fresh },
    stale: { session_id: "s-stale", updated_at: stale },
  });
  const leftovers = fs.readdirSync(tmpRoot).filter((name) => name.startsWith("sessions-map.json.tmp"));
  assert.deepEqual(leftovers, []);
  const loaded = channel.loadSessions(file);
  assert.deepEqual(Object.keys(loaded), ["fresh"]);
  assert.equal(loaded.fresh.session_id, "s-fresh");
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(onDisk), ["fresh"]);
  channel.updateSessionEntry(file, "second", "s-two");
  const merged = channel.loadSessions(file);
  assert.equal(merged.fresh.session_id, "s-fresh");
  assert.equal(merged.second.session_id, "s-two");
  assert.ok(Date.parse(merged.second.updated_at) > now - 1000);
});

// 工作目录解析的测试。
test("workdir picks first existing directory inside workspace_roots and falls back to the first root", () => {
  const outside = path.dirname(setup.workspace);
  const missing = path.join(setup.workspace, "no-such-dir-xyz");
  const text = "先看 " + outside + " 再看 " + missing + " 最后 " + testsDir + "。完毕";
  assert.equal(channel.resolveWorkdir(text), testsDir);
  assert.equal(channel.resolveWorkdir("没有路径"), setup.workspace);
  assert.equal(channel.resolveWorkdir("只有 " + outside), setup.workspace);
});

// 子进程环境变量清理的测试。
test("child env removes CLAUDECODE, CLAUDE_CODE_* and non-CODEX_HOME CODEX_* vars", () => {
  const env = channel.buildChildEnv({
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRY: "x",
    CODEX_HOME: "keep-home",
    CODEX_THREAD_ID: "drop",
    CODEX_SANDBOX: "drop",
    PATH: "p",
    CLAUDE_MODEL: "keep",
  });
  assert.deepEqual(env, { CODEX_HOME: "keep-home", PATH: "p", CLAUDE_MODEL: "keep" });
});

// 无映射时拼接历史记录与工具结果截断的测试。
test("fresh prompt keeps last 20 history entries and truncates tool results", () => {
  const messages = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 12; i++) {
    messages.push({ role: "user", content: "u" + i });
    messages.push({ role: "assistant", content: "a" + i });
  }
  messages.push({ role: "user", content: "最新问题" });
  const conversation = channel.extractConversation({ messages });
  const prompt = channel.buildFreshPrompt(conversation);
  assert.ok(prompt.startsWith("以下是之前的对话记录：\n"));
  assert.ok(prompt.includes("现在的新消息：最新问题"));
  assert.ok(prompt.includes("用户：u2"));
  assert.ok(prompt.includes("助手：a11"));
  assert.equal(prompt.includes("用户：u0"), false);
  assert.equal(prompt.includes("用户：u1\n"), false);
  const toolConversation = channel.extractConversation({
    messages: [
      { role: "user", content: "旧问题" },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "R".repeat(2500) },
          { type: "text", text: "再看这个" },
        ],
      },
    ],
  });
  assert.equal(toolConversation.latestUser, "再看这个");
  assert.equal(toolConversation.entries[2].text.length, 2000);
  assert.equal(toolConversation.entries[2].kind, "tool");
});

// OpenAI 流式 SSE 输出与参数、工具进度的测试。
test("openai SSE streams text chunks, tool progress, stop chunk and DONE", async () => {
  const sessionFile = path.join(tmpRoot, "openai-sessions.json");
  const spawns = [];
  const fake = (cmd, args, options) => {
    const child = makeChild({
      pid: 5001,
      script: (c) => setImmediate(() => {
        finishChild(c, [
          { type: "system", subtype: "init", session_id: "sess-openai-1" },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "你好" }] } },
          { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: path.join(projectDir, "README.md") } }] } },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "完成" }] } },
          { type: "result", subtype: "success", session_id: "sess-openai-1" },
        ], 0);
      }),
    });
    spawns.push({ cmd, args, options, child });
    return child;
  };
  await withSpawn(fake, async () => {
    const body = {
      messages: [
        { role: "system", content: "工作目录 " + testsDir },
        { role: "user", content: "帮我看看" },
      ],
    };
    const res = makeRes();
    await channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: true,
      body,
      publicModel: "claude-sonnet-local",
      sessionFile,
    }, {}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "text/event-stream");
    const raw = res.text();
    assert.ok(raw.endsWith("data: [DONE]\n\n"));
    const blocks = raw.split("\n\n").filter((block) => block.trim() !== "").map((block) => block.trim());
    for (const block of blocks) assert.ok(block.startsWith("data: "));
    assert.equal(blocks[blocks.length - 1], "data: [DONE]");
    const chunks = blocks.slice(0, -1).map((line) => JSON.parse(line.slice(6)));
    assert.ok(chunks.length >= 4);
    for (const chunk of chunks) {
      assert.match(chunk.id, /^chatcmpl-/);
      assert.equal(chunk.object, "chat.completion.chunk");
      assert.equal(typeof chunk.created, "number");
      assert.equal(chunk.model, "claude-sonnet-local");
      assert.equal(chunk.choices.length, 1);
      assert.equal(chunk.choices[0].index, 0);
    }
    assert.equal(chunks[0].choices[0].delta.role, "assistant");
    assert.equal(chunks[0].choices[0].delta.content, "你好");
    assert.equal(chunks[0].choices[0].finish_reason, null);
    for (let i = 1; i < chunks.length - 1; i++) {
      assert.equal(chunks[i].choices[0].delta.role, undefined);
      assert.equal(chunks[i].choices[0].finish_reason, null);
    }
    const textAll = chunks.slice(0, -1).map((c) => c.choices[0].delta.content || "").join("");
    assert.ok(textAll.includes("你好"));
    assert.ok(textAll.includes("\n> [工具] Read "));
    assert.ok(textAll.endsWith("完成"));
    assert.equal(JSON.stringify(chunks).includes("tool_calls"), false);
    const last = chunks[chunks.length - 1];
    assert.equal(last.choices[0].finish_reason, "stop");
    assert.deepEqual(last.choices[0].delta, {});

    assert.equal(spawns.length, 1);
    const { cmd, args, options, child } = spawns[0];
    assert.equal(cmd, setup.fakeClaude);
    const mcpConfig = path.join(setup.runtime, "mcp.generated.json");
    assert.deepEqual(args, [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--setting-sources",
      "user",
      "--permission-mode",
      "default",
      "--allowedTools",
      "Read,Grep,Glob,mcp__agent-team",
      "--mcp-config",
      mcpConfig,
    ]);
    const generated = JSON.parse(fs.readFileSync(mcpConfig, "utf8"));
    assert.equal(generated.mcpServers["agent-team"].command, process.execPath);
    assert.equal(generated.mcpServers["agent-team"].args[0], path.join(__dirname, "..", "bridge.cjs"));
    assert.equal(generated.mcpServers["agent-team"].env.AGENT_TEAM_CONFIG, setup.configFile);
    assert.equal(options.cwd, testsDir);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.CLAUDECODE, undefined);
    const stdinText = child.stdinText();
    assert.ok(stdinText.startsWith("以下是之前的对话记录：\n"));
    assert.ok(stdinText.includes("现在的新消息：帮我看看"));
    const fp = channel.fingerprintForRequest("sonnet", body);
    const saved = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    assert.equal(saved[fp].session_id, "sess-openai-1");
    assert.ok(Date.parse(saved[fp].updated_at) > 0);
  });
});

// Anthropic 流式 SSE 事件顺序与 lead 系统提示词的测试。
test("anthropic SSE emits ordered events and passes lead protocol to --append-system-prompt", async () => {
  const sessionFile = path.join(tmpRoot, "anthropic-sessions.json");
  const goal = "比较三个方案的差异并给出结论和证据以及更多说明超过四十个字符限制测试";
  const spawns = [];
  const fake = (cmd, args, options) => {
    const child = makeChild({
      pid: 5002,
      onWrite: (c) => setImmediate(() => {
        finishChild(c, [
          { type: "system", subtype: "init", session_id: "sess-anthropic-1" },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "A" }] } },
          { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "mcp__agent-team__team_dispatch", input: { models: ["alpha", "beta", "gamma"], goal, role: "member" } }] } },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "B" }] } },
          { type: "result", subtype: "success", session_id: "sess-anthropic-1" },
        ], 0);
      }),
    });
    spawns.push({ cmd, args, options, child });
    return child;
  };
  await withSpawn(fake, async () => {
    const body = {
      system: [{ type: "text", text: "系统说明，目录 " + projectDir }],
      messages: [{ role: "user", content: [{ type: "text", text: "请统筹" }] }],
    };
    const res = makeRes();
    await channel.runClaude({
      model: "opus",
      lead: true,
      protocol: "anthropic",
      stream: true,
      body,
      publicModel: "claude-opus-lead",
      sessionFile,
    }, {}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "text/event-stream");
    const events = parseSse(res.text());
    assert.deepEqual(events.map((e) => e.event), [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    const start = events[0].data;
    assert.equal(start.type, "message_start");
    assert.match(start.message.id, /^msg_/);
    assert.equal(start.message.type, "message");
    assert.equal(start.message.role, "assistant");
    assert.equal(start.message.model, "claude-opus-lead");
    assert.deepEqual(start.message.content, []);
    assert.equal(typeof start.message.usage.input_tokens, "number");
    assert.equal(typeof start.message.usage.output_tokens, "number");
    const blockStart = events[1].data;
    assert.equal(blockStart.type, "content_block_start");
    assert.equal(blockStart.index, 0);
    assert.equal(blockStart.content_block.type, "text");
    const deltas = events.filter((e) => e.event === "content_block_delta");
    for (const d of deltas) {
      assert.equal(d.data.type, "content_block_delta");
      assert.equal(d.data.index, 0);
      assert.equal(d.data.delta.type, "text_delta");
    }
    const text = deltas.map((d) => d.data.delta.text).join("");
    assert.equal(text, "A" + "\n> [派活] alpha,beta,gamma：" + goal.slice(0, 40) + "\n" + "B");
    const stop = events[5].data;
    assert.equal(stop.type, "content_block_stop");
    assert.equal(stop.index, 0);
    const msgDelta = events[6].data;
    assert.equal(msgDelta.type, "message_delta");
    assert.equal(msgDelta.delta.stop_reason, "end_turn");
    const msgStop = events[7].data;
    assert.equal(msgStop.type, "message_stop");

    const { args, options } = spawns[0];
    const leadIndex = args.indexOf("--append-system-prompt-file");
    assert.ok(leadIndex > 0);
    assert.equal(args[leadIndex + 1], channel.LEAD_PROTOCOL_PATH);
    assert.ok(args.every((a) => !String(a).includes("\n")), "no argument may contain a line break");
    assert.equal(args[args.indexOf("--model") + 1], "opus");
    assert.equal(args.includes("--resume"), false);
    assert.equal(options.cwd, projectDir);
  });
});

// tool_use 转进度文字的格式测试。
test("tool_use converts to progress lines with truncated summaries", () => {
  const generic = channel.formatToolProgress({ name: "Bash", input: { command: "x".repeat(100), description: "line1\nline2" } });
  assert.ok(generic.startsWith("\n> [工具] Bash "));
  assert.ok(generic.endsWith("\n"));
  const summary = generic.slice("\n> [工具] Bash ".length, -1);
  assert.ok(summary.length <= 60);
  assert.ok(summary.length > 0);
  assert.equal(summary.includes("\n"), false);
  const dispatchModel = channel.formatToolProgress({ name: "mcp__agent-team__team_dispatch", input: { model: "worker", goal: "G".repeat(80), role: "labor" } });
  assert.equal(dispatchModel, "\n> [派活] worker：" + "G".repeat(40) + "\n");
  const dispatchModels = channel.formatToolProgress({ name: "team_dispatch", input: { models: ["alpha", "beta", "gamma"], goal: "多方意见" } });
  assert.equal(dispatchModels, "\n> [派活] alpha,beta,gamma：多方意见\n");
  const dispatchRole = channel.formatToolProgress({ name: "team_dispatch", input: { role: "think", goal: "检查" } });
  assert.equal(dispatchRole, "\n> [派活] think：检查\n");
});

// 群主协议文件行数与关键字检查。
test("example lead protocol stays within 40 lines and states routing rules", () => {
  assert.equal(channel.LEAD_PROTOCOL_PATH, setup.leadProtocol);
  const text = fs.readFileSync(channel.LEAD_PROTOCOL_PATH, "utf8");
  assert.ok(text.split("\n").length <= 40);
  for (const phrase of ["team_dispatch", "team_status", "wait_seconds", "team_result", "team_apply", "team_review", "write_domain", "models", "labor"]) {
    assert.ok(text.includes(phrase), "missing " + phrase);
  }
});

// 非流式聚合的测试。
test("non-stream aggregates assistant text for openai and anthropic", async () => {
  const fake = () => makeChild({
    pid: 5003,
    script: (c) => setImmediate(() => {
      finishChild(c, [
        { type: "system", subtype: "init", session_id: "sess-nonstream" },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "第一段" }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "第二段" }] } },
      ], 0);
    }),
  });
  await withSpawn(fake, async () => {
    const openaiRes = makeRes();
    await channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: false,
      body: { messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] },
      publicModel: "claude-sonnet-local",
      sessionFile: path.join(tmpRoot, "nonstream-openai.json"),
    }, {}, openaiRes);
    assert.equal(openaiRes.statusCode, 200);
    assert.match(openaiRes.headers["content-type"], /application\/json/);
    const completion = openaiRes.json();
    assert.match(completion.id, /^chatcmpl-/);
    assert.equal(completion.object, "chat.completion");
    assert.equal(completion.model, "claude-sonnet-local");
    assert.equal(completion.choices.length, 1);
    assert.equal(completion.choices[0].index, 0);
    assert.equal(completion.choices[0].message.role, "assistant");
    assert.equal(completion.choices[0].message.content, "第一段第二段");
    assert.equal(completion.choices[0].finish_reason, "stop");

    const anthropicRes = makeRes();
    await channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "anthropic",
      stream: false,
      body: { system: "sys", messages: [{ role: "user", content: "hi" }] },
      publicModel: "claude-sonnet-local",
      sessionFile: path.join(tmpRoot, "nonstream-anthropic.json"),
    }, {}, anthropicRes);
    assert.equal(anthropicRes.statusCode, 200);
    const message = anthropicRes.json();
    assert.match(message.id, /^msg_/);
    assert.equal(message.type, "message");
    assert.equal(message.role, "assistant");
    assert.equal(message.model, "claude-sonnet-local");
    assert.deepEqual(message.content, [{ type: "text", text: "第一段第二段" }]);
    assert.equal(message.stop_reason, "end_turn");
  });
});

// 有映射时 --resume 与 stdin 只传最新用户消息的测试。
test("mapped session adds --resume and sends only the latest user message on stdin", async () => {
  const sessionFile = path.join(tmpRoot, "resume-sessions.json");
  const body = {
    messages: [
      { role: "system", content: "sys prompt" },
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
      { role: "user", content: "追问" },
    ],
  };
  const fp = channel.fingerprintForRequest("opus", body);
  channel.saveSessions(sessionFile, {
    [fp]: { session_id: "sess-old", updated_at: new Date(Date.now() - 60000).toISOString(), message_count: 2 },
  });
  const spawns = [];
  const fake = (cmd, args, options) => {
    const child = makeChild({
      pid: 5004,
      script: (c) => setImmediate(() => {
        finishChild(c, [
          { type: "system", subtype: "init", session_id: "sess-new" },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } },
        ], 0);
      }),
    });
    spawns.push({ cmd, args, options, child });
    return child;
  };
  await withSpawn(fake, async () => {
    const res = makeRes();
    await channel.runClaude({
      model: "opus",
      lead: false,
      protocol: "openai",
      stream: false,
      body,
      publicModel: "claude-opus-lead",
      sessionFile,
    }, {}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().choices[0].message.content, "好的");
    assert.equal(spawns.length, 1);
    const { args, child } = spawns[0];
    const resumeIndex = args.indexOf("--resume");
    assert.ok(resumeIndex > 0);
    assert.equal(args[resumeIndex + 1], "sess-old");
    assert.equal(args[args.indexOf("--model") + 1], "opus");
    assert.equal(child.stdinText(), "追问");
    const saved = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    assert.equal(saved[fp].session_id, "sess-new");
    assert.ok(Date.parse(saved[fp].updated_at) > Date.now() - 10000);
  });
});

// 同指纹并发请求返回 429 的测试。
test("concurrent request with same fingerprint gets 429 and lock releases after finish", async () => {
  const sessionFile = path.join(tmpRoot, "busy-sessions.json");
  const body = { messages: [{ role: "system", content: "busy sys" }, { role: "user", content: "长任务" }] };
  const children = [];
  let spawnCount = 0;
  const fake = () => {
    spawnCount += 1;
    const child = makeChild({ pid: 7000 + spawnCount });
    children.push(child);
    return child;
  };
  await withSpawn(fake, async () => {
    const res1 = makeRes();
    const p1 = channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: false,
      body,
      publicModel: "claude-sonnet-local",
      sessionFile,
    }, {}, res1);
    assert.equal(spawnCount, 1);
    const res2 = makeRes();
    await channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: false,
      body,
      publicModel: "claude-sonnet-local",
      sessionFile,
    }, {}, res2);
    assert.equal(res2.statusCode, 429);
    assert.equal(res2.ended, true);
    assert.match(res2.text(), /这个会话的 Claude 还在处理上一条消息，请稍后再发/);
    assert.equal(spawnCount, 1);
    finishChild(children[0], [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好了" }] } },
    ], 0);
    await p1;
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.json().choices[0].message.content, "好了");

    const res3 = makeRes();
    const p3 = channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: false,
      body,
      publicModel: "claude-sonnet-local",
      sessionFile,
    }, {}, res3);
    assert.equal(spawnCount, 2);
    finishChild(children[1], [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "又好了" }] } },
    ], 0);
    await p3;
    assert.equal(res3.statusCode, 200);
    assert.equal(res3.json().choices[0].message.content, "又好了");
  });
});

// 子进程非零退出且无输出的 502 测试，以及有输出时的正常收尾测试。
test("nonzero exit without text returns 502 JSON; with text it finishes normally", async () => {
  const sessionFile = path.join(tmpRoot, "fail-sessions.json");
  const body = { messages: [{ role: "system", content: "fail sys" }, { role: "user", content: "会失败" }] };
  const fake = (cmd, args, options) => makeChild({
    pid: 8001,
    script: (c) => setImmediate(() => {
      c.stderr.emit("data", Buffer.from("boom-detail"));
      finishChild(c, [], 1);
    }),
  });
  await withSpawn(fake, async () => {
    const res = makeRes();
    await channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: false,
      body,
      publicModel: "claude-sonnet-local",
      sessionFile,
    }, {}, res);
    assert.equal(res.statusCode, 502);
    assert.match(res.headers["content-type"], /application\/json/);
    const payload = res.json();
    assert.match(payload.error.message, /退出码 1/);
    assert.ok(payload.error.message.includes("boom-detail"));
  });
  const fakePartial = () => makeChild({
    pid: 8002,
    script: (c) => setImmediate(() => {
      finishChild(c, [
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "部分" }] } },
      ], 2);
    }),
  });
  await withSpawn(fakePartial, async () => {
    const res = makeRes();
    await channel.runClaude({
      model: "sonnet",
      lead: false,
      protocol: "openai",
      stream: true,
      body,
      publicModel: "claude-sonnet-local",
      sessionFile: path.join(tmpRoot, "fail-stream.json"),
    }, {}, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.text().includes("部分"));
    assert.ok(res.text().endsWith("data: [DONE]\n\n"));
  });
});

// 不同对话首句相同且无会话标识时，第二个请求不复用旧会话。
test("same first sentence without session id does not resume", async () => {
  const sessionFile = path.join(tmpRoot, "no-cross-session.json");
  const spawns = [];
  let counter = 0;
  const fake = (cmd, args, options) => {
    counter += 1;
    const child = makeChild({
      pid: 9100 + counter,
      script: (c) => setImmediate(() => {
        finishChild(c, [
          { type: "system", subtype: "init", session_id: "sess-cross-" + counter },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "回答" + counter }] } },
        ], 0);
      }),
    });
    spawns.push({ cmd, args, options, child });
    return child;
  };
  await withSpawn(fake, async () => {
    const body = { messages: [{ role: "user", content: "继续" }] };
    const res1 = makeRes();
    await channel.runClaude({
      model: "sonnet", lead: false, protocol: "openai", stream: false,
      body, publicModel: "claude-sonnet-local", sessionFile,
    }, {}, res1);
    assert.equal(res1.statusCode, 200);
    const res2 = makeRes();
    await channel.runClaude({
      model: "sonnet", lead: false, protocol: "openai", stream: false,
      body, publicModel: "claude-sonnet-local", sessionFile,
    }, {}, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(spawns.length, 2);
    assert.equal(spawns[0].args.includes("--resume"), false);
    assert.equal(spawns[1].args.includes("--resume"), false);
    assert.ok(spawns[1].child.stdinText().includes("以下是之前的对话记录"));
    assert.ok(spawns[1].child.stdinText().includes("现在的新消息：继续"));
  });
});

// 相同 x-session-id 的两轮请求第二轮应 --resume 且只传最新用户消息。
test("same x-session-id second turn resumes and sends only latest user message", async () => {
  const sessionFile = path.join(tmpRoot, "client-session.json");
  const spawns = [];
  let counter = 0;
  const fake = (cmd, args, options) => {
    counter += 1;
    const child = makeChild({
      pid: 9200 + counter,
      script: (c) => setImmediate(() => {
        finishChild(c, [
          { type: "system", subtype: "init", session_id: "sess-client-" + counter },
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" + counter }] } },
        ], 0);
      }),
    });
    spawns.push({ cmd, args, options, child });
    return child;
  };
  await withSpawn(fake, async () => {
    const req = { headers: { "x-session-id": "conv-header-1" } };
    const body1 = {
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "第一问" },
      ],
    };
    const res1 = makeRes();
    await channel.runClaude({
      model: "sonnet", lead: false, protocol: "openai", stream: false,
      body: body1, publicModel: "claude-sonnet-local", sessionFile,
    }, req, res1);
    assert.equal(res1.statusCode, 200);
    const body2 = {
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "第一问" },
        { role: "assistant", content: "答1" },
        { role: "user", content: "追问" },
      ],
    };
    const res2 = makeRes();
    await channel.runClaude({
      model: "sonnet", lead: false, protocol: "openai", stream: false,
      body: body2, publicModel: "claude-sonnet-local", sessionFile,
    }, req, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(spawns.length, 2);
    const resumeIndex = spawns[1].args.indexOf("--resume");
    assert.ok(resumeIndex > 0);
    assert.equal(spawns[1].args[resumeIndex + 1], "sess-client-1");
    assert.equal(spawns[1].child.stdinText(), "追问");
  });
});

// 总超时会杀掉子进程、释放同指纹锁并允许下一次请求。
test("total timeout releases lock and next same-fingerprint request is not 429", async () => {
  const sessionFile = path.join(tmpRoot, "timeout-sessions.json");
  const saved = process.env.ELL_CLAUDE_TIMEOUT_MS;
  let spawnCount = 0;
  const fake = () => {
    spawnCount += 1;
    if (spawnCount === 1) return makeChild({ pid: 4194200 });
    return makeChild({
      pid: 4194201,
      script: (c) => setImmediate(() => {
        finishChild(c, [
          { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "恢复正常" }] } },
        ], 0);
      }),
    });
  };
  await withSpawn(fake, async () => {
    const body = { messages: [{ role: "user", content: "会挂住的任务" }] };
    try {
      process.env.ELL_CLAUDE_TIMEOUT_MS = "100";
      const res1 = makeRes();
      await channel.runClaude({
        model: "sonnet", lead: false, protocol: "openai", stream: false,
        body, publicModel: "claude-sonnet-local", sessionFile,
      }, {}, res1);
      assert.equal(res1.ended, true);
      assert.equal(res1.statusCode, 504);
      assert.ok(res1.text().includes("超时"));
    } finally {
      if (saved === undefined) delete process.env.ELL_CLAUDE_TIMEOUT_MS;
      else process.env.ELL_CLAUDE_TIMEOUT_MS = saved;
    }
    const res2 = makeRes();
    await channel.runClaude({
      model: "sonnet", lead: false, protocol: "openai", stream: false,
      body, publicModel: "claude-sonnet-local", sessionFile,
    }, {}, res2);
    assert.notEqual(res2.statusCode, 429);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.json().choices[0].message.content, "恢复正常");
    assert.equal(spawnCount, 2);
  });
});

// stderr 中的密钥样式应脱敏后再返回。
test("scrub removes secrets from returned error detail", async () => {
  const sessionFile = path.join(tmpRoot, "scrub-sessions.json");
  const fake = () => makeChild({
    pid: 9300,
    script: (c) => setImmediate(() => {
      c.stderr.emit("data", Buffer.from("leak sk-test1234567890abcdef and Bearer abcdefghijklmnop token=supersecret"));
      finishChild(c, [], 1);
    }),
  });
  await withSpawn(fake, async () => {
    const res = makeRes();
    await channel.runClaude({
      model: "sonnet", lead: false, protocol: "openai", stream: false,
      body: { messages: [{ role: "user", content: "脱敏测试" }] },
      publicModel: "claude-sonnet-local", sessionFile,
    }, {}, res);
    assert.equal(res.statusCode, 502);
    const text = res.text();
    assert.equal(text.includes("sk-test1234567890abcdef"), false);
    assert.equal(text.includes("abcdefghijklmnop"), false);
    assert.equal(text.includes("supersecret"), false);
    assert.ok(text.includes("***"));
    assert.equal(channel.scrubSecrets("api_key: secretvalue123").includes("secretvalue123"), false);
  });
});

test("stream emits progress after idle interval", async () => {
  const oldProgress = process.env.ELL_CLAUDE_PROGRESS_MS;
  const oldKeepalive = process.env.ELL_CLAUDE_KEEPALIVE_MS;
  process.env.ELL_CLAUDE_PROGRESS_MS = "20";
  process.env.ELL_CLAUDE_KEEPALIVE_MS = "5";
  try {
    let child;
    await withSpawn(() => {
      child = makeChild({ pid: 9401 });
      return child;
    }, async () => {
      const res = makeRes();
      const promise = channel.runClaude({ model: "sonnet", lead: false, protocol: "openai", stream: true,
        body: { messages: [{ role: "user", content: "idle" }] }, publicModel: "claude-sonnet-local",
        sessionFile: path.join(tmpRoot, "progress-sessions.json") }, {}, res);
      await new Promise((resolve) => setTimeout(resolve, 40));
      child.emit("close", 0, null);
      await promise;
      assert.match(res.text(), /仍在处理，已用 \d+ 分钟；最近一步：思考中/);
    });
  } finally {
    if (oldProgress === undefined) delete process.env.ELL_CLAUDE_PROGRESS_MS; else process.env.ELL_CLAUDE_PROGRESS_MS = oldProgress;
    if (oldKeepalive === undefined) delete process.env.ELL_CLAUDE_KEEPALIVE_MS; else process.env.ELL_CLAUDE_KEEPALIVE_MS = oldKeepalive;
  }
});

test("result line finishes stream and non-stream responses without killing child", async () => {
  for (const stream of [false, true]) {
    let child;
    await withSpawn(() => {
      child = makeChild({ pid: 0, script: (c) => setImmediate(() => {
        c.stdout.emit("data", Buffer.from(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "result-text" }] } }) + "\n"));
        c.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", session_id: "result-session" }) + "\n"));
      }) });
      return child;
    }, async () => {
      const res = makeRes();
      await Promise.race([
        channel.runClaude({ model: "sonnet", lead: false, protocol: "openai", stream,
          body: { messages: [{ role: "user", content: stream ? "result-stream" : "result-json" }] },
          publicModel: "claude-sonnet-local", sessionFile: path.join(tmpRoot, "result-" + stream + ".json") }, {}, res),
        new Promise((_, reject) => setTimeout(() => reject(new Error("result did not finish")), 1000)),
      ]);
      assert.equal(res.ended, true);
      assert.equal(child.killed, undefined);
      assert.match(res.text(), /result-text/);
    });
  }
});

test("exit without close finishes after configurable grace period", async () => {
  const oldGrace = process.env.ELL_CLAUDE_EXIT_GRACE_MS;
  process.env.ELL_CLAUDE_EXIT_GRACE_MS = "50";
  try {
    await withSpawn(() => makeChild({ pid: 0, script: (c) => setImmediate(() => {
      c.stdout.emit("data", Buffer.from(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "exit-text" }] } }) + "\n"));
      c.emit("exit", 0);
    }) }), async () => {
      const res = makeRes();
      await channel.runClaude({ model: "sonnet", lead: false, protocol: "openai", stream: false,
        body: { messages: [{ role: "user", content: "exit-only" }] }, publicModel: "claude-sonnet-local",
        sessionFile: path.join(tmpRoot, "exit-only.json") }, {}, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().choices[0].message.content, "exit-text");
    });
  } finally {
    if (oldGrace === undefined) delete process.env.ELL_CLAUDE_EXIT_GRACE_MS; else process.env.ELL_CLAUDE_EXIT_GRACE_MS = oldGrace;
  }
});

test("close after result does not duplicate response", async () => {
  let child;
  await withSpawn(() => {
    child = makeChild({ pid: 0, script: (c) => setImmediate(() => {
      c.stdout.emit("data", Buffer.from(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "once" }] } }) + "\n"));
      c.stdout.emit("data", Buffer.from(JSON.stringify({ type: "result", session_id: "once-session" }) + "\n"));
      setImmediate(() => c.emit("close", 0));
    }) });
    return child;
  }, async () => {
    const res = makeRes();
    await channel.runClaude({ model: "sonnet", lead: false, protocol: "openai", stream: false,
      body: { messages: [{ role: "user", content: "close-after-result" }] }, publicModel: "claude-sonnet-local",
      sessionFile: path.join(tmpRoot, "close-after-result.json") }, {}, res);
    const first = res.text();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(res.text(), first);
    assert.equal((res.text().match(/once/g) || []).length, 1);
  });
});

test("idle progress note reports no new activity", async () => {
  const oldProgress = process.env.ELL_CLAUDE_PROGRESS_MS;
  const oldKeepalive = process.env.ELL_CLAUDE_KEEPALIVE_MS;
  const oldIdle = process.env.ELL_CLAUDE_IDLE_NOTE_MS;
  process.env.ELL_CLAUDE_PROGRESS_MS = "10";
  process.env.ELL_CLAUDE_KEEPALIVE_MS = "5";
  process.env.ELL_CLAUDE_IDLE_NOTE_MS = "10";
  try {
    let child;
    await withSpawn(() => { child = makeChild({ pid: 0 }); return child; }, async () => {
      const res = makeRes();
      const pending = channel.runClaude({ model: "sonnet", lead: false, protocol: "openai", stream: true,
        body: { messages: [{ role: "user", content: "idle-note" }] }, publicModel: "claude-sonnet-local",
        sessionFile: path.join(tmpRoot, "idle-note.json") }, {}, res);
      await new Promise((resolve) => setTimeout(resolve, 35));
      child.emit("close", 0);
      await pending;
      assert.match(res.text(), /没有新动作/);
    });
  } finally {
    if (oldProgress === undefined) delete process.env.ELL_CLAUDE_PROGRESS_MS; else process.env.ELL_CLAUDE_PROGRESS_MS = oldProgress;
    if (oldKeepalive === undefined) delete process.env.ELL_CLAUDE_KEEPALIVE_MS; else process.env.ELL_CLAUDE_KEEPALIVE_MS = oldKeepalive;
    if (oldIdle === undefined) delete process.env.ELL_CLAUDE_IDLE_NOTE_MS; else process.env.ELL_CLAUDE_IDLE_NOTE_MS = oldIdle;
  }
});

function withLeadImageDir(name, fn) {
  const previous = process.env.ELL_LEAD_IMAGE_DIR;
  const dir = path.join(tmpRoot, name);
  process.env.ELL_LEAD_IMAGE_DIR = dir;
  try { return fn(dir); }
  finally {
    if (previous === undefined) delete process.env.ELL_LEAD_IMAGE_DIR;
    else process.env.ELL_LEAD_IMAGE_DIR = previous;
  }
}

test("OpenAI data URL image is saved and represented by its path", () => {
  withLeadImageDir("lead-image-openai", (dir) => {
    const bytes = Buffer.from("openai image bytes");
    const url = "data:image/png;base64," + bytes.toString("base64");
    const text = channel.extractConversation({ messages: [{ role: "user", content: [{ type: "input_text", text: "看图" }, { type: "image_url", image_url: { url } }] }] }).latestUser;
    const name = crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 16) + ".png";
    assert.equal(text, "看图\n[图片已存为文件，请用 Read 工具查看：" + path.join(dir, name).replace(/\\/g, "/") + "]");
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
  });
});

test("Anthropic base64 image is saved with media type extension", () => {
  withLeadImageDir("lead-image-anthropic", (dir) => {
    const bytes = Buffer.from("anthropic image bytes");
    const text = channel.extractConversation({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: bytes.toString("base64") } }] }] }).latestUser;
    const name = crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 16) + ".jpg";
    assert.equal(text, "[图片已存为文件，请用 Read 工具查看：" + path.join(dir, name).replace(/\\/g, "/") + "]");
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
  });
});

test("same image produces stable text and one file across calls and fingerprints", () => {
  withLeadImageDir("lead-image-stable", (dir) => {
    const bytes = Buffer.from("same image");
    const content = [{ type: "input_image", image_url: "data:image/webp;base64," + bytes.toString("base64") }];
    const firstBody = { messages: [{ role: "user", content }, { role: "user", content: "当前问题" }] };
    const secondBody = { messages: [{ role: "user", content }, { role: "user", content: "当前问题" }] };
    const firstText = channel.extractConversation(firstBody).entries[0].text;
    const secondText = channel.extractConversation(secondBody).entries[0].text;
    assert.equal(firstText, secondText);
    assert.equal(channel.computeHistoryFingerprint("sonnet", firstBody), channel.computeHistoryFingerprint("sonnet", secondBody));
    assert.equal(fs.readdirSync(dir).length, 1);
  });
});

test("http image URL is represented as a link without downloading", () => {
  withLeadImageDir("lead-image-url", (dir) => {
    const url = "https://example.test/image.png?token=abc";
    const text = channel.extractConversation({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url } }] }] }).latestUser;
    assert.equal(text, "[图片链接：" + url + "]");
    assert.equal(fs.existsSync(dir), false);
  });
});

test("invalid base64 image does not throw", () => {
  withLeadImageDir("lead-image-invalid", () => {
    assert.doesNotThrow(() => {
      const text = channel.extractConversation({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "%%%bad-base64%%%" } }] }] }).latestUser;
      assert.equal(text, "[图片无法保存：base64 格式无效]");
    });
  });
});

test("mixed text and image blocks retain their original order", () => {
  withLeadImageDir("lead-image-order", () => {
    const bytes = Buffer.from("ordered image");
    const body = { messages: [{ role: "user", content: [
      { type: "text", text: "前文" },
      { type: "image_url", image_url: { url: "data:image/gif;base64," + bytes.toString("base64") } },
      { type: "input_text", text: "后文" },
    ] }] };
    const text = channel.extractConversation(body).latestUser;
    assert.ok(text.startsWith("前文\n[图片已存为文件，请用 Read 工具查看："));
    assert.ok(text.endsWith("\n后文"));
    assert.ok(text.indexOf("前文") < text.indexOf("[图片已存为文件"));
    assert.ok(text.indexOf("[图片已存为文件") < text.indexOf("后文"));
  });
});

test("image larger than 20 MB is not saved", () => {
  withLeadImageDir("lead-image-large", (dir) => {
    const encoded = "A".repeat(Math.ceil((20 * 1024 * 1024 + 1) * 4 / 3));
    const text = channel.extractConversation({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: encoded } }] }] }).latestUser;
    assert.equal(text, "[图片过大未保存：约 21 MB]");
    assert.equal(fs.existsSync(dir), false);
  });
});
