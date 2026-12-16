# agent-team

A small stdio **MCP server** that turns one agent (the *lead*) into a team lead: it dispatches task cards to other models — Codex CLI, Claude Code CLI or any OpenAI-compatible HTTP endpoint — runs every task in an **isolated copy** of the files, and lets the lead read the diff, apply it back and record a verdict.

No dependencies beyond Node.js ≥ 20 and `git` (used for `git diff --no-index`). Windows is the primary platform; Linux/macOS work too.

> 中文简介：agent-team 是一个 stdio MCP 派活桥。群主（任意支持 MCP 的 Agent）用 `team_dispatch` 把任务卡派给 Codex / Claude Code / OpenAI 兼容模型，任务在副本里执行，群主看 diff 后 `team_apply` 合回、`team_review` 记结论。所有路径、模型名、接口地址和密钥来源都在配置文件里。

## Tools

| Tool | What it does |
| --- | --- |
| `team_dispatch` | Create a task card (`goal`, `acceptance`, `role`, `workdir`; labor also needs a relative `write_domain`). `member`/`think` cards can fan out to 2–4 models with `models`. |
| `team_status` | Status of one task, a fan-out group, or the latest 20 tasks; `wait_seconds` (≤ 600) blocks until done. |
| `team_result` | Result text, diff and changed files of a task. |
| `team_apply` | Copy a finished labor task's changes back into `workdir`. Refuses if the originals changed meanwhile or if anything falls outside `write_domain`; rolls back on partial failure. |
| `team_review` | Record `pass` / `rework` / `fail` plus a note in the ledger. `fail` releases the task's `write_domain`. |
| `team_models` | Dispatchable models and the default model per role. |

Roles: `labor` edits files (only its `write_domain` is copied in); `think` and `member` are read-only and answer in their final reply; `lead` coordinates.

### Execution per backend

| Backend | How it runs | Read-only roles | Labor |
| --- | --- | --- | --- |
| `codex` | `codex exec` in the task copy | `-s read-only` | `-s workspace-write` (only the copy is writable) |
| `claude` | `claude -p` in a separate copy under `runtime_root/claude-ws` | `--allowedTools Read,Grep,Glob` | `--permission-mode acceptEdits --allowedTools Read,Grep,Glob,Edit,Write` |
| `http` | OpenAI-compatible `/chat/completions` with two function tools | `read_source` (read a file slice from the copy) | `read_source` + `check_change` (unique find-and-replace in the copy; JS files must still pass `node --check`) |

Full access is **never** the default. To give labor more power you must say so in the config, for example `"labor_sandbox": "danger-full-access"` for Codex or adding `Bash` to `backends.claude.labor_tools`. Even then the member works on a copy; nothing reaches your workdir until the lead calls `team_apply`.

> Windows note: if your Codex build does not support the `workspace-write` sandbox on Windows, labor tasks will fail; either use WSL or set `labor_sandbox` to `danger-full-access` explicitly (the copy isolation still applies, the OS sandbox does not).

## Install

```sh
git clone <this repo> agent-team
cd agent-team
cp examples/team.config.example.json team.config.json      # Windows: copy examples\team.config.example.json team.config.json
npm test                                                    # optional; tests use a temporary config
```

Edit `team.config.json`:

- `workspace_roots` — directories a task's `workdir` and `context_files` must live in. Everything else is rejected.
- `runtime_root` — where tasks, the ledger and router sessions are stored (default `~/.agent-team`).
- `models` — your model ids. `backend` is `codex`, `claude` or `http`; `upstream` is the name passed to that backend.
- `defaults` — model id per role; `fallback` — model to retry with when one fails; `blocked_models` — ids that must never be dispatched.
- `backends.codex.command` / `bin_dir` — `codex` on `PATH`, an absolute path, or a directory searched for the newest `codex.exe`/`codex`.
- `backends.claude.command` / `args_prefix` — `claude` on `PATH` or an absolute path; `args_prefix` for wrappers that need a sub-command.
- `backends.http.base_url` — the OpenAI-compatible base URL (`…/v1`). The API key comes from the env var named in `api_key_env` (default `AGENT_TEAM_HTTP_API_KEY`), or from `api_key_file` (plain text, or JSON where `api_key_file_entry` selects an `{id, apiKey}` entry). Each model may override `base_url`, `api_key_env`, `api_key_file`, `headers`.

Config lookup order: `AGENT_TEAM_CONFIG` env var → `team.config.json` next to `bridge.cjs` → `~/.agent-team/team.config.json`. Paths may use `~` and `${ENV_VAR}`; relative paths are resolved against the config file's directory. Never commit `team.config.json` (it is in `.gitignore`).

## Register the MCP server

**Claude Code**

```sh
claude mcp add agent-team --scope user -e AGENT_TEAM_CONFIG=/abs/path/agent-team/team.config.json -- node /abs/path/agent-team/bridge.cjs
```

Or put `examples/mcp.example.json` (with real absolute paths) into your project's `.mcp.json`.

**Codex CLI** (`~/.codex/config.toml`)

```toml
[mcp_servers.agent-team]
command = "node"
args = ["/abs/path/agent-team/bridge.cjs"]
env = { AGENT_TEAM_CONFIG = "/abs/path/agent-team/team.config.json" }
```

**Any other MCP client**: run `node bridge.cjs` over stdio (newline-delimited JSON-RPC, protocol versions 2024-11-05 … 2025-11-25).

On Windows use forward slashes or escaped backslashes in JSON, e.g. `"C:/tools/agent-team/bridge.cjs"`.

## Lead protocol

`examples/lead-protocol.example.md` (English) and `examples/lead-protocol.zh.example.md` (Chinese) describe how a lead should dispatch, wait, review and report. Paste one into your lead agent's system prompt / `CLAUDE.md` / `AGENTS.md`, or point `router.lead_protocol` at your own copy.

## Optional: local router

`router.cjs` is an **optional** OpenAI/Anthropic-compatible HTTP proxy (default `127.0.0.1:3090`). It is not started by the bridge unless you set `"router": { "start_with_bridge": true }`; otherwise run it yourself with `node router.cjs`.

- Requests are forwarded to `router.upstream` (or the `ELL_ROUTER_UPSTREAM` env var), retrying while the upstream is restarting.
- Model ids listed in `router.local_models` are answered by the local Claude Code CLI instead; entries with `"lead": true` run Claude with the lead protocol and the agent-team MCP server attached, so any OpenAI-compatible chat client can talk to a lead.
- Model ids in `router.lead_handoff.models` are forwarded upstream with `x-agent-router: 1`; if the upstream answers with header `x-agent-route: lead`, the router discards that response and lets the local Claude lead answer.
- The router's Claude gets `router.claude.allowed_tools` (default `Read,Grep,Glob,mcp__agent-team`) and `permission_mode` (default `default`). Add `Edit,Write,Bash` there only if you want the lead to change files or run commands itself.
- The MCP config handed to that Claude is generated at `runtime_root/mcp.generated.json` unless `router.mcp_config` is set.

## Layout

```
bridge.cjs          MCP server (tools above)
runner.cjs          runs one task in its copy (spawned detached by bridge)
router.cjs          optional local HTTP router
claude-channel.cjs  router → Claude Code CLI adapter (streaming, session resume)
lib/config.cjs      config loading and validation
lib/store.cjs       task directories, status, ledger
lib/paths.cjs       path containment helpers (no lowercase prefix tricks)
lib/exec.cjs        command resolution (.exe/.cmd on Windows), child env, process-tree kill
examples/           config, MCP registration and lead protocol examples
tests/              node:test suites; they create a temporary config and never touch your real one
```

Each task lives in `runtime_root/tasks/<task_id>/` with `card.json`, `status.json`, `prompt.md`, `result.md`, `diff.patch`, `log.txt`, and `base/` + `ws/` copies.

## Development

```sh
npm run check   # node --check on every source file
npm test        # node --test
```

Set `AGENT_TEAM_NO_RUN=1` to create tasks without starting the runner (used by tests).

## License

Apache-2.0. See [LICENSE](LICENSE).
