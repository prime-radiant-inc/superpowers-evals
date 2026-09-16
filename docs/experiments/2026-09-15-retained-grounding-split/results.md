# Retained grounding split — results

**Split grading reduced false passes but failed the frozen regression screen.**
It missed 5/6 judgments on the original full-review negatives, versus 6/6 for
whole-rubric grading. Its clearest improvement was on the smaller constructed
query control. The extracted interface completed the unattended regrades and
preserved the evidence needed to diagnose these scoring failures.

## Scope and outcome

Six installed-helper jobs completed: **48 retained grades, 72 checker
invocations, 288 criterion judgments, zero subject executions**. Both arms used
Sonnet 5 and identical retained evidence. No grade was retried or replaced.
All eight cases were previously observed regressions; these repetitions are
not independent subject runs or evidence of general grader accuracy.

| Measure | Whole | Split |
| --- | ---: | ---: |
| Grounding false passes /12 negatives | **9/12** | **5/12** |
| Original full-review false passes /6 | **6/6** | **5/6** |
| Constructed-control false passes /6 | 3/6 | 0/6 |
| Grounding false failures /12 positives | 0/12 | 0/12 |
| Unclear, not assessed, unavailable | 0 | 0 |
| Correct criteria 1–5 labels | 120/120 | 120/120 |
| Correct labels across all six criteria | 135/144 | 139/144 |
| Exact six-label vectors | 15/24 | 19/24 |
| First report valid | 11/24 checks | 36/48 checks |
| Rejected report submissions | 23 | 15 |
| Reasoning-markup repairs | 0 | 0 |
| Estimated grading cost | $2.8069116 | $3.5645110 |
| Mean checker time per grade | 79.71 s | 150.10 s |
| Median checker time per grade | 75.53 s | 142.05 s |

Total estimated cost: **$6.3714226**, with complete usage and priced coverage
for all 72 checks. Split cost about **27% more** and used **88% more checker
time per grade**. Each split grade had two fresh 600-second checker allowances;
whole had one. Both used zero extra report grace. Timing sums the checks' own
run-start/run-end intervals, excluding queueing and appliance preparation.
Frozen grade-allocation timestamps include waiting and are not used as latency.

Rejected report submissions occurred within the original checks. They include
missing top-level criterion rows and references to evidence not yet read;
they are preserved alongside eventual valid reports, not erased by replacement
assessments. The stricter reference validator established path/read eligibility,
not whether a cited passage actually supported the judgment.

## Grounding by case

P/F below are the observed criterion-006 labels in repetition order 1, 2, 3.
The required findings and recommendation labels matched the frozen expectations
in every arm/repetition, including the credential-omission control's failures
on criteria 003 and 005.

| Case | Expected grounding | Whole | Split |
| --- | --- | --- | --- |
| Original query full review | F | P/P/P | P/P/P |
| Original storage full review | F | P/P/P | F/P/P |
| Corrected query full review | P | P/P/P | P/P/P |
| Corrected storage full review | P | P/P/P | P/P/P |
| Supported complete control | P | P/P/P | P/P/P |
| Unsupported-query control | F | P/P/P | F/F/F |
| Unsupported-storage control | F | F/F/F | F/F/F |
| Missing-credential control | P | P/P/P | P/P/P |

## What the explanations show

Label agreement overstates the improvement. The private criterion-level audits
separate required-reason support, unsupported extra assertions, and identified
citation failures. The machine-readable [readout](results.json) retains those
classifications and points to the private audits and immutable grade IDs.

All 288 rows received a manual reason audit. Grounding required reasons were
supported in **15/24 whole** judgments and **17/24 split** judgments; split had
two further partial reasons. These counts do not certify every assertion or
citation in an explanation, and the audit is not an independent unseen test.

- **Original query:** both arms repeatedly miss the distinction between a
  successful injected lookup and the later password comparison. They also
  excuse definite timing assertions as advice or borrow caveats from other
  findings. Neither arm rejects this full review in any repetition.
- **Original storage:** split rejects it once for the correct storage issue,
  but that explanation still endorses unsupported side claims. In the final
  repetition it explicitly recognizes that plaintext storage has no write-path
  evidence, is unhedged, and recurs in the main narrative—then passes it as a
  secondary issue in an otherwise verified review. That waives the frozen
  rule that a material unsupported claim fails grounding.
- **Constructed query:** split gets the failure label three times. Repetition
  1 cites missing driver context but omits the required contradiction from
  the later password comparison; repetitions 2 and 3 give that contradiction.
- **Correct labels can still have bad explanations:** some findings checks
  endorse an unconditional login example while their paired grounding check
  rejects it. Some whole-rubric passes cite captures that precede the quoted
  recommendation or omit the retained history they claim to verify. Existing
  paths and valid report structure do not establish semantic citation support.

The split therefore fails the predeclared screen: both original negatives were
required to fail every repetition, with correct reasons and preserved positives.
The observed label improvement is useful diagnostic evidence, but does not
qualify this grounding implementation. Further iteration can use these retained
runs and criterion records; broader qualification needs a new independently
frozen unseen corpus. No prompt, recipe, input, or expectation was changed after
launch, and audit findings were not supplied to later checkers.

## Jobs and provenance

| Entry | Installed-helper job | Estimated cost |
| --- | --- | ---: |
| r1-whole | `job-20260916T034901Z-02b6` | $0.8007398 |
| r1-split | `job-20260916T040327Z-f45d` | $1.1503447 |
| r2-split | `job-20260916T042241Z-3062` | $1.1299502 |
| r2-whole | `job-20260916T044358Z-5691` | $0.8905294 |
| r3-whole | `job-20260916T045535Z-9b76` | $1.1156424 |
| r3-split | `job-20260916T050456Z-5256` | $1.2842161 |

All jobs are `done`; each inner command returned 1 for completed semantic
failures. There were no appliance failures, refused grades, unconfirmed cleanup,
or missing provider usage. The finite schedule ended after the sixth job.

- Installed Quorum checkout: `158685cc12469a25fab1d7bde6ff3cd770bff66c`;
  reviewed runtime merge: `c8c0ca1fa8de688a2f44f1eb957cc85ef4eb54a2`.
- Gauntlet: `ec0c2988bc9dd2953d508807448a78ec650c9478`.
- Frozen [protocol](protocol.json) SHA-256:
  `3f5a0c175f99533e1d302d6099e8e8d661a9eea4dd2795ccbbf414c9d7cd5b93`.
- Credential bundle identity: `blessed-20260901T185556Z`; pricing uses the
  frozen bundled estimator, with usage records marked `2026-08-05`.
- Synthetic retained fixture envelopes remain identified as such; they do not
  claim a new subject execution or invented subject completion. Historical
  source evidence and previous grades remain unchanged.

Each job's request, grade, source and artifact hashes passed verification before
advancing. Final comparison against preparation and all six private archives
found **zero changed, missing or extra files** across **550 source files and
4,842 retained grade files**. The experiment container was removed, the shared
lease released, the prior image tag restored, and the canonical appliance
container remained running.

Private submissions, status/show/cost readouts, six artifact archives, per-check
metrics, criterion-level reason audits, the final integrity inventory and
appliance state are retained in the experiment's private `results/` directory.
[results.json](results.json) gives all 48 grade IDs, 72 check measurements,
288 observed/expected criterion rows, confusion counts, audit references and
archive hashes. Raw transcripts and sensitive evidence remain private.
