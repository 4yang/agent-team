"use strict";

// 测试用的临时配置：工作区、运行目录都在系统临时目录下，不依赖任何个人绝对路径。
// 必须在 require 任何 agent-team 模块之前先 require 本文件。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-test-")));
const workspace = path.join(base, "workspace");
const runtime = path.join(base, "runtime");
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(runtime, { recursive: true });

const leadProtocol = path.join(__dirname, "..", "..", "examples", "lead-protocol.example.md");
const fakeCli = path.join(base, "bin", "fake-cli.cjs");
const fakeClaude = path.join(base, "bin", process.platform === "win32" ? "claude.exe" : "claude");

const config = {
  workspace_roots: [workspace],
  runtime_root: runtime,
  models: {
    worker: { backend: "codex", upstream: "test-codex-model", default_roles: ["labor"] },
    reviewer: { backend: "claude", upstream: "test-claude-model", default_roles: ["think"] },
    alpha: { backend: "http", upstream: "test-http-alpha", default_roles: ["member"] },
    beta: { backend: "http", upstream: "test-http-beta" },
    gamma: { backend: "codex", upstream: "test-codex-gamma" },
    hidden: { backend: "claude", upstream: "test-hidden" },
    executor: { backend: "http", upstream: "test-http-executor", cli_model: "test-exec-model", default_roles: ["member"] }
  },
  blocked_models: ["hidden"],
  defaults: { lead: "reviewer", think: "reviewer", member: "alpha", labor: "worker" },
  fallback: {},
  backends: {
    codex: { bin_dir: path.join(base, "codex-bin-missing") },
    claude: { command: fakeClaude },
    http: { base_url: "http://127.0.0.1:9/v1", api_key_env: "AGENT_TEAM_TEST_KEY" },
    // 命令行执行器：测试里用 node 跑一个假脚本（见 tests/cli-executor.test.cjs）。
    cli: { command: process.execPath, args: [fakeCli, "-p", "--model", "{model}", "--output-format", "json"], preface: "test preface" }
  },
  router: {
    persistent_lead: true,
    persistent_require_client_session: false,
    upstream: "http://127.0.0.1:9",
    local_models: {
      "local-sonnet": { claude_model: "sonnet", lead: false },
      "local-lead": { claude_model: "opus", lead: true }
    },
    lead_handoff: { models: ["router-auto"], claude_model: "opus" },
    lead_protocol: leadProtocol,
    claude: { command: fakeClaude, allowed_tools: "Read,Grep,Glob,mcp__agent-team", permission_mode: "default" }
  }
};

fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
fs.writeFileSync(fakeCli, "process.stdin.resume();\n", "utf8");

const configFile = path.join(base, "team.config.json");
fs.writeFileSync(configFile, JSON.stringify(config, null, 2), "utf8");
process.env.AGENT_TEAM_CONFIG = configFile;
// 账本也放进临时目录，测试不会碰任何真实账本。
process.env.AGENT_TEAM_LEDGER = path.join(runtime, "ledger.jsonl");

process.on("exit", () => {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
});

module.exports = { base, workspace, runtime, configFile, fakeClaude, fakeCli, leadProtocol };
