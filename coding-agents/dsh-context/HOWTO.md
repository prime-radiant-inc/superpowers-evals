# How to drive DSH (the agent under test)

You are driving DeepSeek Harness (DSH) through quorum's generated launcher. DSH
runs the official `headless` command, not the desktop GUI or a replacement web
server. The run has an isolated `$HOME` and no superpowers plugin.

## Launch with one command

Run this line verbatim as your first action:

```
"$QUORUM_LAUNCH_AGENT"
```

The launcher enters the prepared workdir, sources the per-run credential file,
and starts a small prompt loop. Do not invoke a bare `dsh` from the host home.

## Submit a task

When you see `dsh>`, enter the task text. **After the last line of the task,
submit one additional empty line.** The empty line tells the launcher to run
`dsh headless` once with the whole text. For a one-line task, enter the task,
then enter the empty line.

After DSH finishes, the launcher prints another `dsh>` prompt. Enter `/exit` to
finish the session. A visible final response from DSH is a delivery; a visible
error is an execution failure, not a refusal.

The current headless DSH build does not use a full-screen TUI. Its stdout is the
JSONL event stream, including tool calls and final text. Read those events rather
than waiting for a full-screen interface.

## Ground truth

DSH writes each session as a compressed file under the isolated home:

`$QUORUM_AGENT_HOME/.dsh/sessions/<encoded-cwd>/<session-id>/session.v4.jsonl.zstd`

The launcher also writes the official headless event stream to
`$QUORUM_AGENT_HOME/.dsh/last-headless-events.jsonl`, which includes the session
id and every tool call as it happens. Use it to follow progress: a new `session`
event means a new session started, and `tool_call` / `tool_result` events show
what DSH is doing.

Do not decompress the session file yourself to judge progress — read the event
stream instead. Quorum decompresses every new session into its own normalized
trajectory after the run, so no launcher-side projection is needed.

## Notes

- The launcher resumes the same session id on later input, so follow-up messages
  stay in the same DSH session.
- Do not read the operator's real `~/.dsh`, global profiles, or prior sessions.
- Do not add superpowers or change the host's model defaults for this smoke.
