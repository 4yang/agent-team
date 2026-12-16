"use strict";

require("./helpers/setup.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const { before, after } = require("node:test");

const router = require("../router.cjs");

const upstreamState = {
  headers: null,
  bodyText: "",
  path: null,
  lead: false,
  delay: 80,
  sentAll: false,
  destroyMidStream: false,
  hangHeaders: false
};

let upstreamServer = null;
let hungResponses = [];
let routerServer = null;
let routerPort = 0;

// 函数用途说明：在 require 层把本地 Claude 通道换成可观测的桩，不依赖并行产物。
function installClaudeStub(t) {
  const calls = [];
  const stub = {
    runClaude: async (opts, req, res) => {
      calls.push(opts);
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ stub: true, model: opts.model, lead: opts.lead }));
    }
  };
  const channelPath = path.join(__dirname, "..", "claude-channel.cjs");
  let resolved = null;
  try {
    resolved = require.resolve(channelPath);
  } catch (error) {
    resolved = null;
  }
  if (resolved) {
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: stub };
  }
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "./claude-channel.cjs" && parent && typeof parent.filename === "string" && parent.filename.endsWith("router.cjs")) {
      return stub;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    if (resolved) {
      delete require.cache[resolved];
    }
  });
  return calls;
}

// 函数用途说明：启动假上游与被测路由服务，端口均随机分配。
before(async () => {
  upstreamServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      upstreamState.headers = Object.assign({}, req.headers);
      upstreamState.bodyText = Buffer.concat(chunks).toString("utf8");
      upstreamState.path = req.url;
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ object: "list", data: [{ id: "remote-model", object: "model", owned_by: "remote" }] }));
        return;
      }
      if (upstreamState.lead) {
        res.statusCode = 200;
        res.setHeader("x-agent-route", "lead");
        res.setHeader("content-type", "text/event-stream");
        res.end("data: SHOULD_BE_DISCARDED\n\n");
        return;
      }
      if (upstreamState.hangHeaders) {
        hungResponses.push(res);
        return;
      }
      if (upstreamState.destroyMidStream) {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream");
        res.write("data: first\n\n");
        setTimeout(() => res.destroy(), 20);
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      upstreamState.sentAll = false;
      res.write("data: first\n\n");
      setTimeout(() => {
        res.write("data: second\n\n");
        res.end();
        upstreamState.sentAll = true;
      }, upstreamState.delay);
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  process.env.ELL_ROUTER_UPSTREAM = "http://127.0.0.1:" + upstreamServer.address().port;
  routerServer = http.createServer(router.handle);
  await new Promise((resolve) => routerServer.listen(0, "127.0.0.1", resolve));
  routerPort = routerServer.address().port;
});

// 函数用途说明：所有测试结束后关闭两个本地服务并清理环境变量。
after(async () => {
  for (const res of hungResponses) {
    try {
      res.destroy();
    } catch (error) {
    }
  }
  hungResponses = [];
  if (typeof routerServer.closeAllConnections === "function") routerServer.closeAllConnections();
  if (typeof upstreamServer.closeAllConnections === "function") upstreamServer.closeAllConnections();
  await new Promise((resolve) => routerServer.close(resolve));
  await new Promise((resolve) => upstreamServer.close(resolve));
  delete process.env.ELL_ROUTER_UPSTREAM;
});

// 函数用途说明：经路由发一个请求，并按到达顺序收集响应块。
function request(method, urlPath, body, headers, onChunk) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const finalHeaders = Object.assign({}, headers);
    if (payload !== undefined) {
      finalHeaders["content-type"] = "application/json";
    }
    const req = http.request({
      host: "127.0.0.1",
      port: routerPort,
      method: method,
      path: urlPath,
      headers: finalHeaders
    }, (res) => {
      const chunks = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({
          status: res.statusCode,
          headers: res.headers,
          chunks: chunks,
          text: chunks.join("")
        });
      };
      res.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        chunks.push(text);
        if (onChunk) {
          onChunk(text);
        }
      });
      res.on("end", finish);
      res.on("aborted", finish);
      res.on("close", finish);
      res.on("error", finish);
    });
    req.on("error", (error) => {
      reject(error);
    });
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

test("GET /v1/models 在末尾追加两个本地模型", async () => {
  const response = await request("GET", "/v1/models", undefined, { authorization: "Bearer unit-test" });
  assert.equal(response.status, 200);
  assert.equal(upstreamState.headers.authorization, "Bearer unit-test");
  const json = JSON.parse(response.text);
  assert.equal(json.data.length, 3);
  assert.equal(json.data[0].id, "remote-model");
  assert.deepEqual(json.data[1], { id: "local-sonnet", object: "model", owned_by: "local" });
  assert.deepEqual(json.data[2], { id: "local-lead", object: "model", owned_by: "local" });
});

test("远程失败时 models 只返回两个本地模型", async () => {
  const saved = process.env.ELL_ROUTER_UPSTREAM;
  process.env.ELL_ROUTER_UPSTREAM = "http://127.0.0.1:1";
  try {
    const response = await request("GET", "/v1/models");
    assert.equal(response.status, 200);
    assert.equal(response.headers["x-agent-upstream"], "down");
    const json = JSON.parse(response.text);
    assert.equal(json.data.length, 2);
    assert.equal(json.data[0].id, "local-sonnet");
    assert.equal(json.data[1].id, "local-lead");
  } finally {
    process.env.ELL_ROUTER_UPSTREAM = saved;
  }
});

test("普通模型请求的 SSE 分块原样实时到达且头被过滤", async () => {
  upstreamState.lead = false;
  upstreamState.delay = 120;
  let firstChunkBeforeUpstreamEnd = false;
  const response = await request("POST", "/v1/chat/completions", { model: "gpt-test", stream: true }, { "x-secret": "leak-me" }, (text) => {
    if (text.includes("data: first") && !upstreamState.sentAll) {
      firstChunkBeforeUpstreamEnd = true;
    }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "text/event-stream");
  assert.equal(firstChunkBeforeUpstreamEnd, true);
  assert.equal(response.chunks.length, 2);
  assert.equal(response.text, "data: first\n\ndata: second\n\n");
  assert.equal(upstreamState.headers["x-secret"], undefined);
  assert.equal(JSON.parse(upstreamState.bodyText).model, "gpt-test");
  upstreamState.delay = 80;
});

test("router-auto 转发时带上 x-agent-router 头", async () => {
  upstreamState.lead = false;
  const response = await request("POST", "/v1/messages", { model: "router-auto", stream: false }, { "x-api-key": "unit-key" });
  assert.equal(response.status, 200);
  assert.equal(upstreamState.headers["x-agent-router"], "1");
  assert.equal(upstreamState.headers["x-api-key"], "unit-key");
  assert.equal(JSON.parse(upstreamState.bodyText).model, "router-auto");
  assert.ok(response.text.includes("data: first"));
});

test("远程 x-agent-route 为 lead 时改调 runClaude 并丢弃原响应体", async (t) => {
  const calls = installClaudeStub(t);
  upstreamState.lead = true;
  const response = await request("POST", "/v1/chat/completions", { model: "router-auto", stream: true });
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.text);
  assert.equal(payload.stub, true);
  assert.ok(!response.text.includes("SHOULD_BE_DISCARDED"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "opus");
  assert.equal(calls[0].lead, true);
  assert.equal(calls[0].protocol, "openai");
  assert.equal(calls[0].stream, true);
  assert.equal(calls[0].publicModel, "router-auto");
  assert.equal(calls[0].body.model, "router-auto");
  upstreamState.lead = false;
});

test("本地模型名直接调用 runClaude 且协议按路径区分", async (t) => {
  const calls = installClaudeStub(t);
  await request("POST", "/v1/messages", { model: "local-sonnet", stream: true });
  await request("POST", "/v1/chat/completions", { model: "local-lead", stream: false });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, "sonnet");
  assert.equal(calls[0].lead, false);
  assert.equal(calls[0].protocol, "anthropic");
  assert.equal(calls[0].publicModel, "local-sonnet");
  assert.equal(calls[1].model, "opus");
  assert.equal(calls[1].lead, true);
  assert.equal(calls[1].protocol, "openai");
  assert.equal(calls[1].stream, false);
});

test("count_tokens 原样转发，其他路径返回 404", async () => {
  const tokens = await request("POST", "/v1/messages/count_tokens", { model: "gpt-test" });
  assert.equal(tokens.status, 200);
  assert.equal(JSON.parse(upstreamState.bodyText).model, "gpt-test");
  const missing = await request("GET", "/not-found");
  assert.equal(missing.status, 404);
});

test("端口被占用时 start 返回 null 且不抛错", async (t) => {
  const blocker = http.createServer((req, res) => res.end("occupied"));
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => blocker.close(resolve));
  });
  const logs = [];
  const originalLog = console.error;
  console.error = (line) => logs.push(String(line));
  let result;
  try {
    result = await router.start(blocker.address().port);
  } finally {
    console.error = originalLog;
  }
  assert.equal(result, null);
  assert.ok(logs.some((line) => line.includes("ell-router 已在运行，跳过")));
});

test("流式响应头发出后上游断开不让路由崩溃，后续请求仍可用", async () => {
  upstreamState.destroyMidStream = true;
  upstreamState.lead = false;
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args.map(String).join(" "));
  let first;
  try {
    first = await request("POST", "/v1/chat/completions", { model: "gpt-test", stream: true });
  } finally {
    console.error = originalError;
    upstreamState.destroyMidStream = false;
  }
  assert.equal(first.status, 200);
  assert.ok(first.text.includes("data: first"));
  assert.ok(logs.some((line) => line.includes("after headers sent")));
  await new Promise((resolve) => setTimeout(resolve, 30));
  upstreamState.delay = 20;
  const second = await request("POST", "/v1/chat/completions", { model: "gpt-test", stream: true });
  assert.equal(second.status, 200);
  assert.ok(second.text.includes("data: first"));
  assert.ok(second.text.includes("data: second"));
  upstreamState.delay = 80;
});

test("请求体超过 20MB 返回 413", async () => {
  const payload = Buffer.alloc(20 * 1024 * 1024 + 1024, 0x61);
  const response = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: routerPort,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        "content-type": "application/json",
        "content-length": payload.length
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode, text: chunks.join("") }));
    });
    req.on("error", (error) => {
      reject(error);
    });
    req.end(payload);
  });
  assert.equal(response.status, 413);
});

test("上游迟迟不返回响应头时超时返回 504", async () => {
  const savedTimeout = process.env.ELL_ROUTER_TIMEOUT_MS;
  const savedStreamTimeout = process.env.ELL_ROUTER_STREAM_HEADER_TIMEOUT_MS;
  upstreamState.hangHeaders = true;
  upstreamState.lead = false;
  process.env.ELL_ROUTER_TIMEOUT_MS = "150";
  process.env.ELL_ROUTER_STREAM_HEADER_TIMEOUT_MS = "150";
  try {
    const started = Date.now();
    const response = await request("POST", "/v1/chat/completions", { model: "gpt-test", stream: false });
    assert.equal(response.status, 504);
    assert.ok(Date.now() - started < 5000);
  } finally {
    upstreamState.hangHeaders = false;
    if (savedTimeout === undefined) delete process.env.ELL_ROUTER_TIMEOUT_MS;
    else process.env.ELL_ROUTER_TIMEOUT_MS = savedTimeout;
    if (savedStreamTimeout === undefined) delete process.env.ELL_ROUTER_STREAM_HEADER_TIMEOUT_MS;
    else process.env.ELL_ROUTER_STREAM_HEADER_TIMEOUT_MS = savedStreamTimeout;
    for (const res of hungResponses) {
      try {
        res.destroy();
      } catch (error) {
      }
    }
    hungResponses = [];
  }
});
