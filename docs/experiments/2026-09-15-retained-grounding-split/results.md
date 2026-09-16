# Retained grounding split — live run record

## Launch

Drew authorized launch after selecting the same-model split comparison.
The first ordinary installed-helper job was submitted on 2026-09-16 at
03:49:01 UTC. This experiment grades retained evidence only.

- Installed quorum checkout: `158685cc12469a25fab1d7bde6ff3cd770bff66c`.
  Runtime is the reviewed merge `c8c0ca1f`; later commits contain setup data.
- Gauntlet: `ec0c2988bc9dd2953d508807448a78ec650c9478`.
- Frozen protocol SHA-256:
  `3f5a0c175f99533e1d302d6099e8e8d661a9eea4dd2795ccbbf414c9d7cd5b93`.
- The 534 original evidence files, eight rubrics, both recipes and the blessed
  bundle identity passed preflight. Expected labels remain outside evidence.
- Six jobs run sequentially with the recorded operational stop rules. No
  automatic retry or replacement of failed assessments is authorized.

## Scheduled jobs

| Schedule entry | Appliance job | State |
| --- | --- | --- |
| r1-whole | `job-20260916T034901Z-02b6` | running |
| r1-split | — | not started |
| r2-split | — | not started |
| r2-whole | — | not started |
| r3-whole | — | not started |
| r3-split | — | not started |

No outcome or complete cost claim is made while the first job is running.
Private submissions, job/grade artifacts and readouts are retained with the
experiment's preparation and launch records. This file will preserve failed
attempts and unstarted schedule entries as well as successful completions.
