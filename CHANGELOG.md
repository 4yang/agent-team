# 更新记录

## 0.2.0

面向使用派活桥的开发者，相对首个公开版的新能力：

**派活更稳**
- 写域冲突改为排队：与在跑/排队的单重叠时不再拒派，返回 `waiting_for`，前一单结束后自动开跑（最多等 90 分钟）。完成超过 2 小时仍没人 apply/review 的单不再占写域（apply 自带原文件哈希校验兜底）。
- 收单预检：只读角色的 workdir 太大、labor 的输入文本超出模型上限时，收单就拒，不再派出去才失败；验收太短、labor 没声明 `output_format` 时返回 `warnings`。
- 模型熔断：同一模型最近 3 单都失败/超时（收单/排队/复制失败不计）且最近一单在 2 小时内，暂停派给它；确认修好后传 `allow_paused_model: true`。
- 交付格式检查：`output_format`（json/jsonl/md）、`output_file`、`required_fields`。不合格时把原因附进提示自动重做一次，仍不合格判 failed；同时检查乱码。
- `team_status` 发现执行进程已不在时返回 `interrupted`，死进程不再占写域；可选等待预算（`status.wait_budget_seconds`），累计等满就立即返回并附 `hint`，由代码而不是提示词约束群主别干等。
- 失败原因（`primary_error` / `error`）一定写进账本；状态和账本里的长文本截断到约 8 KB，完整内容留在 `log.txt`。

**健壮性**
- 流式文件哈希（超过 2 GiB 的文件不再导致整单失败）；`status.json` 解析失败时拒绝用空对象覆盖；`atomicWrite` 在 Windows 上被占用时重试。
- 回退到备用模型时日志追加（不覆盖）并把工作副本重置到派单时基线。
- Windows 下 runner 经 `cmd /c start /b` 启动：每单不弹终端窗口，群主超时 `taskkill /T` 也不会连带杀掉正在干活的成员进程。
- 路由改为独立后台进程（`router.start_with_bridge`），bridge 重启不带走路由；`scripts/router-keeper.ps1` 守护并记录崩溃原因。
- `node --test` 运行时账本自动写到临时文件，不污染真实账本。

**新能力**
- `cli_model` + `backends.cli`：把任意“命令行执行器”（输出 Claude Code 风格 JSON）接成成员，在任务副本里真实读文件、跑命令、改文件，改动经 `team_apply` 写回。
- 常驻群主（`router.persistent_lead`）：每个对话对应一个一直开着的 Claude Code 进程，可用它自带的定时/唤醒无人值守推进；请求超时或客户端断开不中断，下次回复开头汇报；10 分钟无进展自动中断换做法；路由重启后自动接回仍有有效定时的会话。
- 群主一轮收尾：收到 `result` 行就结束本轮，不再等所有管道关闭；长时间没有新动作时进度行会提示。
- 请求里的图片块（OpenAI `image_url` / Anthropic `image`）保存成文件，把路径交给 Claude。
- `tools/wait.cjs`：派活后在后台等任务或任务组结束，退出即可唤醒群主。

## English summary

The 0.2.0 release adds queued write domains, bounded intake checks, delivery format validation, circuit breaking, streaming file hashes, atomic status writes, isolated CLI executors, persistent lead sessions, image handling and the wait helper. Persistent lead mode is opt in in the public example configuration; when enabled, use a stable client session id and remember that the trusted CLI executor is unsandboxed.
