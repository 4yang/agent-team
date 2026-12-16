"use strict";
// 上游网关部署重启的空档里，路由等一等重试，而不是把 502/连接失败直接甩给客户端。
require("./helpers/setup.cjs");
process.env.ELL_ROUTER_RESTART_RETRY_MS = "30";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const router = require("../router.cjs");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function post(port, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/chat/completions", headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("反向代理 502 页面期间重试，上游回来后正常返回", async () => {
  let calls = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls++;
      if (calls <= 2) { res.writeHead(502, { "content-type": "text/html" }); res.end("<html>502 Bad Gateway</html>"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const up = await listen(upstream);
  process.env.ELL_ROUTER_UPSTREAM = "http://127.0.0.1:" + up;
  const proxy = http.createServer(router.handle);
  const port = await listen(proxy);
  try {
    const r = await post(port, { model: "gpt-test" });
    assert.equal(r.status, 200);
    assert.equal(calls, 3);
  } finally {
    proxy.close(); upstream.close(); delete process.env.ELL_ROUTER_UPSTREAM;
  }
});

test("上游网关自己返回的 JSON 502 照常透传，不重试", async () => {
  let calls = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls++;
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream said no" } }));
    });
  });
  const up = await listen(upstream);
  process.env.ELL_ROUTER_UPSTREAM = "http://127.0.0.1:" + up;
  const proxy = http.createServer(router.handle);
  const port = await listen(proxy);
  try {
    const r = await post(port, { model: "gpt-test" });
    assert.equal(r.status, 502);
    assert.equal(calls, 1);
    assert.match(r.text, /upstream said no/);
  } finally {
    proxy.close(); upstream.close(); delete process.env.ELL_ROUTER_UPSTREAM;
  }
});

test("连接被拒时重试，上游起来后成功", async () => {
  // 先占一个端口再关掉，得到一个暂时连不上的地址；稍后在同一端口起服务。
  const probe = http.createServer();
  const up = await listen(probe);
  await new Promise((r) => probe.close(r));
  process.env.ELL_ROUTER_UPSTREAM = "http://127.0.0.1:" + up;
  const proxy = http.createServer(router.handle);
  const port = await listen(proxy);
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end("{\"ok\":true}"); });
  });
  setTimeout(() => upstream.listen(up, "127.0.0.1"), 150);
  try {
    const r = await post(port, { model: "gpt-test" });
    assert.equal(r.status, 200);
  } finally {
    proxy.close(); upstream.close(); delete process.env.ELL_ROUTER_UPSTREAM;
  }
});
