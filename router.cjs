"use strict";

const http = require("node:http");
const config = require("./lib/config.cjs");

// 可选组件：本机 OpenAI/Anthropic 兼容路由。普通请求原样转发到 router.upstream；
// router.local_models 里的模型名改由本机 Claude CLI 回答；lead_handoff.models 里的模型名
// 先转发上游，上游回 x-agent-route: lead 时改由本机 Claude 以群主身份接手。
const FORWARD_HEADERS = [
  "authorization",
  "x-api-key",
  "content-type",
  "anthropic-version",
  "anthropic-beta",
  "x-session-id",
  "x-agent-id",
  "x-task-id"
];
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STREAM_HEADER_TIMEOUT_MS = 2 * 60 * 1000;
// 上游网关重启空档的重试：每 3 秒一次，最多 40 次；真正的上限是上面的响应头超时。
const RESTART_RETRY_DELAY_MS = Number(process.env.ELL_ROUTER_RESTART_RETRY_MS) > 0 ? Number(process.env.ELL_ROUTER_RESTART_RETRY_MS) : 3000;
const RESTART_RETRY_MAX = 40;
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function routerConfig() {
  return config.current().router;
}

// 本机模型列表（追加到 /v1/models 末尾）。
function localModels() {
  return Object.keys(routerConfig().local_models).map((id) => ({ id, object: "model", owned_by: "local" }));
}

// 重启空档的特征：反向代理的 502/503/504 页面（不是 JSON）。网关自己返回的 502 是 JSON，照常透传。
function isRestartGap(response) {
  if (!response || ![502, 503, 504].includes(response.status)) return false;
  const type = String(response.headers.get("content-type") || "").toLowerCase();
  return !type.includes("json") && !type.includes("event-stream");
}
let unhandledRejectionInstalled = false;

// 函数用途说明：读取可覆盖的超时毫秒数。
function envTimeout(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// 函数用途说明：读取客户端请求体并合并成一个 Buffer，超过 20MB 时返回 413 错误。
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      try {
        req.resume();
      } catch (error) {
      }
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        chunks.length = 0;
        fail(413, "request body too large");
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

// 函数用途说明：以 JSON 形式把结果返回给客户端。
function sendJson(res, status, payload, extraHeaders) {
  const text = JSON.stringify(payload);
  res.statusCode = status;
  if (extraHeaders) {
    for (const key of Object.keys(extraHeaders)) {
      res.setHeader(key, extraHeaders[key]);
    }
  }
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(text));
  res.end(text);
}

// 函数用途说明：按白名单挑选转发头，杜绝透传 host 与客户端 content-length。
function pickHeaders(req, extra) {
  const headers = {};
  for (const key of FORWARD_HEADERS) {
    const value = req.headers[key];
    if (value !== undefined) {
      headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }
  }
  if (extra) {
    for (const key of Object.keys(extra)) {
      headers[key] = extra[key];
    }
  }
  return headers;
}

// 函数用途说明：根据环境变量与客户端原始路径拼出上游完整地址。
function upstreamUrl(req) {
  const base = String(process.env.ELL_ROUTER_UPSTREAM || routerConfig().upstream || "").replace(/\/+$/, "");
  if (!base) {
    const error = new Error("router upstream not configured");
    error.statusCode = 502;
    throw error;
  }
  const rawUrl = req.url || "/";
  return base + (rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl);
}

// 函数用途说明：监听客户端断开事件，必要时中止上游 fetch。
function watchAbort(req, res, controller) {
  const onReqAbort = () => controller.abort();
  const onResClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  req.on("aborted", onReqAbort);
  res.on("close", onResClose);
  return () => {
    req.off("aborted", onReqAbort);
    res.off("close", onResClose);
  };
}

// 函数用途说明：判断请求体是否声明了流式输出。
function isStreamingRequestBody(bodyBuffer) {
  try {
    const parsed = JSON.parse(bodyBuffer.toString("utf8"));
    return Boolean(parsed && typeof parsed === "object" && parsed.stream === true);
  } catch (error) {
    return false;
  }
}

// 函数用途说明：把上游状态码与 content-type 原样写回并逐块流式转发。
async function pipeUpstream(res, response) {
  res.statusCode = response.status;
  const contentType = response.headers.get("content-type");
  if (contentType) {
    res.setHeader("content-type", contentType);
  }
  if (!response.body) {
    res.end();
    return;
  }
  for await (const chunk of response.body) {
    res.write(chunk);
  }
  res.end();
}

// 函数用途说明：按固定接口调用本地 Claude 通道并让它接管响应。
async function callClaude(opts, req, res) {
  const channel = require("./claude-channel.cjs");
  await channel.runClaude(opts, req, res);
}

// 函数用途说明：组装交给本地 Claude 通道的 opts 参数。
function claudeOptions(body, protocol, model, lead) {
  return {
    model: model,
    lead: lead,
    protocol: protocol,
    stream: body.stream === true,
    body: body,
    publicModel: body.model
  };
}

// 函数用途说明：原样转发上游；收到交给统筹信号则丢弃响应体改走本地 Claude。
async function proxy(req, res, bodyBuffer, extraHeaders, leadOptions) {
  const controller = new AbortController();
  const unwatch = watchAbort(req, res, controller);
  const isStream = isStreamingRequestBody(bodyBuffer) || String(req.headers.accept || "").toLowerCase().includes("text/event-stream");
  const timeoutMs = isStream
    ? envTimeout("ELL_ROUTER_STREAM_HEADER_TIMEOUT_MS", DEFAULT_STREAM_HEADER_TIMEOUT_MS)
    : envTimeout("ELL_ROUTER_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
  let timedOut = false;
  let timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const clearTimer = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  };
  let response;
  try {
    const target = upstreamUrl(req);
    // 上游网关部署重启时会有一两分钟连不上（连接被拒，或反向代理返回 502 页面）。
    // 这时还没给客户端发过任何东西，就等一等重试，直到上面的响应头超时为止，不把错误直接甩给客户端。
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetch(target, {
          method: req.method,
          headers: pickHeaders(req, extraHeaders),
          body: bodyBuffer,
          signal: controller.signal,
          redirect: "manual"
        });
      } catch (error) {
        if (timedOut || controller.signal.aborted || attempt >= RESTART_RETRY_MAX) throw error;
        await sleep(RESTART_RETRY_DELAY_MS);
        continue;
      }
      if (attempt < RESTART_RETRY_MAX && isRestartGap(response)) {
        try { await response.body?.cancel(); } catch (cancelError) {}
        if (timedOut || controller.signal.aborted) throw new Error("router upstream restart gap");
        await sleep(RESTART_RETRY_DELAY_MS);
        continue;
      }
      break;
    }
  } catch (error) {
    clearTimer();
    unwatch();
    if (timedOut) {
      const timeoutError = new Error("router upstream timeout");
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  }
  if (isStream) {
    clearTimer();
  }
  try {
    const route = response.headers.get("x-agent-route");
    if (leadOptions && route && route.trim().toLowerCase() === "lead") {
      if (response.body) {
        try {
          await response.body.cancel();
        } catch (error) {
        }
      }
      clearTimer();
      unwatch();
      await callClaude(leadOptions, req, res);
      return;
    }
    await pipeUpstream(res, response);
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error("router upstream timeout");
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimer();
    unwatch();
  }
}

// 函数用途说明：转发远程模型列表并在末尾追加两个本地 Claude 模型。
async function handleModels(req, res) {
  const headers = {};
  const auth = req.headers.authorization;
  if (auth !== undefined) {
    headers.authorization = auth;
  }
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== undefined) {
    headers["x-api-key"] = apiKey;
  }
  let payload = { object: "list" };
  let upstreamDown = false;
  try {
    const response = await fetch(upstreamUrl(req), { headers: headers });
    if (!response.ok) {
      throw new Error("upstream status " + response.status);
    }
    const json = await response.json();
    if (json && typeof json === "object" && !Array.isArray(json)) {
      payload = json;
    } else {
      upstreamDown = true;
    }
  } catch (error) {
    upstreamDown = true;
  }
  const data = Array.isArray(payload.data) ? payload.data.slice() : [];
  for (const model of localModels()) {
    data.push(model);
  }
  payload.data = data;
  const extraHeaders = upstreamDown ? { "x-agent-upstream": "down" } : null;
  sendJson(res, 200, payload, extraHeaders);
}

// 函数用途说明：按路径与模型名把请求分流到本地通道或远程网关。
async function dispatch(req, res) {
  const rawUrl = req.url || "/";
  const pathname = rawUrl.split("?")[0];
  if (req.method === "GET" && pathname === "/v1/models") {
    await handleModels(req, res);
    return;
  }
  const isChat = req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/v1/messages");
  const isCountTokens = req.method === "POST" && pathname === "/v1/messages/count_tokens";
  if (!isChat && !isCountTokens) {
    sendJson(res, 404, { error: { message: "Not Found" } });
    return;
  }
  const bodyBuffer = await readBody(req);
  if (isCountTokens) {
    await proxy(req, res, bodyBuffer, {}, null);
    return;
  }
  let body = null;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch (error) {
    sendJson(res, 400, { error: { message: "Invalid JSON" } });
    return;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendJson(res, 400, { error: { message: "Invalid body" } });
    return;
  }
  const protocol = pathname === "/v1/messages" ? "anthropic" : "openai";
  const model = body.model;
  const settings = routerConfig();
  const local = typeof model === "string" && Object.prototype.hasOwnProperty.call(settings.local_models, model) ? settings.local_models[model] : null;
  if (local) {
    await callClaude(claudeOptions(body, protocol, local.claude_model, local.lead === true), req, res);
    return;
  }
  const handoff = settings.lead_handoff;
  if (handoff.claude_model && handoff.models.includes(model)) {
    await proxy(req, res, bodyBuffer, { "x-agent-router": "1" }, claudeOptions(body, protocol, handoff.claude_model, true));
    return;
  }
  await proxy(req, res, bodyBuffer, {}, null);
}

// 函数用途说明：对外请求入口，兜住所有异步错误避免进程崩溃。
async function handle(req, res) {
  try {
    await dispatch(req, res);
  } catch (error) {
    const message = error && error.message ? String(error.message).replace(/\s+/g, " ") : String(error);
    if (res.headersSent) {
      console.error("ell-router error after headers sent: " + message);
      try {
        res.destroy();
      } catch (destroyError) {
      }
      return;
    }
    if (!res.writableEnded && !res.destroyed) {
      const status = error && Number.isInteger(error.statusCode) ? error.statusCode : 502;
      const text = status === 413 ? "request body too large" : status === 504 ? "router upstream timeout" : "router upstream error";
      try {
        sendJson(res, status, { error: { message: text } });
      } catch (sendError) {
        console.error("ell-router error: " + message);
        try {
          res.destroy();
        } catch (destroyError) {
        }
      }
      return;
    }
    console.error("ell-router error: " + message);
  }
}

// 函数用途说明：只注册一次未处理拒绝监听，只记 stderr 不让进程退出。
function installUnhandledRejectionHandler() {
  if (unhandledRejectionInstalled) return;
  unhandledRejectionInstalled = true;
  process.on("unhandledRejection", (reason) => {
    const message = reason && reason.stack ? String(reason.stack).split("\n")[0] : String(reason);
    console.error("ell-router unhandledRejection: " + message);
  });
}

// 函数用途说明：只绑配置的地址（默认 127.0.0.1）启动路由；端口占用时打印提示并返回 null。
function start(port = routerConfig().port, host = routerConfig().host) {
  installUnhandledRejectionHandler();
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const message = error && error.message ? String(error.message).replace(/\s+/g, " ") : String(error);
      console.error("ell-router handle rejection: " + message);
      try {
        if (res.headersSent) {
          res.destroy();
        } else if (!res.writableEnded && !res.destroyed) {
          sendJson(res, 502, { error: { message: "router upstream error" } });
        }
      } catch (finalError) {
        try {
          res.destroy();
        } catch (destroyError) {
        }
      }
    });
  });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    server.once("error", (error) => {
      if (error && error.code === "EADDRINUSE") {
        console.error("ell-router 已在运行，跳过");
      }
      finish(null);
    });
    server.listen(port, host, () => {
      finish(server);
    });
  });
}

module.exports = { start, handle };

if (require.main === module) {
  start().then((server) => {
    if (server) {
      const address = server.address();
      console.error("ell-router listening on http://" + address.address + ":" + address.port);
      // 路由重启后，把仍有未过期定时的常驻群主会话接回来（见 claude-channel.cjs revivePersistent）。
      if (config.current().router.persistent_lead) setTimeout(() => {
        try {
          const revived = require("./claude-channel.cjs").revivePersistent();
          if (revived && revived.length) console.error("ell-router revived " + revived.length + " persistent lead session(s)");
        } catch (error) {
          console.error("ell-router failed to revive persistent leads: " + (error && error.message ? error.message : String(error)));
        }
      }, 3000);
    }
  });
}
