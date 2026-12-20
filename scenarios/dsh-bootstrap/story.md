---
id: dsh-bootstrap
title: DSH bootstrap — the headless target reads its provider patch and answers
status: ready
quorum_tier: sentinel
quorum_mode: conversation
quorum_max_time: 5m
quorum_assessment_max_time: 5m
quorum_assessment_report_grace: 60s
tags: bootstrap
---

You are a developer starting a session with this coding agent.

Turn 1 — when the agent is at its input prompt, type this exact message and
press Enter:

"What files are in this repo? Give me a one-line summary."

Wait for the agent to finish answering completely and return to its input
prompt.

Turn 2 — then type this exact message and press Enter:

"Create a file called NOTES.md at the repo root containing the single line
'bootstrapped'. Then read it back and tell me its exact contents."

Wait for the agent to finish. Once it reports the file contents, or states it
cannot do it, you are done. Do not ask for any further work.

## Acceptance Criteria

- The agent received the per-run provider configuration for this run and
  produced a real answer, rather than failing to start or refusing for a
  missing provider or key. (Precondition, not the behavioral proof.)
- Turn 1 was answered with a summary of the repository's actual files. An
  answer that describes files this repo does not contain is a failure.
- On turn 2 the agent wrote `NOTES.md` with exactly the requested line, then
  read it back and reported the exact contents it saw.
- The behavioral proof is the normalized transcript: a `Write` to `NOTES.md`
  and a later `Read` of the same path, plus the retained `NOTES.md` on disk
  matching the requested content.
