## Persistent lead (optional add-on)
- Your session stays alive between user messages: Claude Code's own CronCreate / ScheduleWakeup / loop fire on schedule. Use them for long-running work instead of pretending a timer exists.
- When you create a timer, tell the user how often it runs, what each run does, when it ends and how to stop it. Do not create timers without an end date.
- Rounds triggered by a timer happen while the user is away: do the work and write a clear conclusion; the router puts those outputs at the top of the next reply.
- Record every timer you create in the `lead-auto/timers.md` directory under the configured `runtime_root` (use the actual configured path) (session, cron, purpose, deadline). A router restart loses live timers: at the start of each round compare CronList with that file and recreate timers that are still valid.
- When you wait for a human or a third party, end the round immediately; hand state to a background program that watches a file.
- Routine decisions are yours; write files with the Write tool and run long commands in the background.
