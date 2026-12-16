"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync, execFile } = require("node:child_process");

// 在 PATH 里找可执行文件。Windows 上按 .exe → .cmd → .bat 顺序找（libuv 只会自己补 .exe/.com）。
function findOnPath(command) {
  const dirs = String(process.env.PATH || process.env.Path || "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" && !path.extname(command) ? [".exe", ".cmd", ".bat", ".com", ""] : [""];
  for (const extension of extensions) {
    for (const directory of dirs) {
      const candidate = path.join(directory, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

// cmd.exe 参数加引号：整体包双引号，内部双引号写成两个。
function quoteCmd(value) {
  const text = String(value);
  if (/[\r\n]/.test(text)) throw new Error("argument with line break cannot be passed through cmd.exe");
  return "\"" + text.replace(/"/g, "\"\"") + "\"";
}

// 把 (命令, 参数) 变成 spawn 可直接用的形式；Windows 上 .cmd/.bat 经 cmd.exe 启动。
function resolveSpawn(command, args) {
  let file = command;
  if (!/[\\/]/.test(command)) file = findOnPath(command) || command;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const line = "\"" + [file, ...args].map(quoteCmd).join(" ") + "\"";
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", line], options: { windowsVerbatimArguments: true } };
  }
  return { file, args, options: {} };
}

// 去掉嵌套会话标记，避免子进程误以为自己运行在另一个 Claude/Codex 会话里。
function childEnv(baseEnv = process.env, extra) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    const upper = key.toUpperCase();
    if (upper === "CLAUDECODE") continue;
    if (upper.startsWith("CLAUDE_CODE_")) continue;
    if (upper.startsWith("CODEX_") && upper !== "CODEX_HOME") continue;
    env[key] = value;
  }
  return Object.assign(env, extra);
}

// 结束整棵进程树，避免子孙进程变成孤儿继续写同一份副本。
function killProcessTree(pid, sync = true) {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      if (sync) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    } catch {}
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
}

module.exports = { findOnPath, quoteCmd, resolveSpawn, childEnv, killProcessTree };
