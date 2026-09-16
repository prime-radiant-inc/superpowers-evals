# Retained grounding split experiment — 2026-09-15

**Status: completed; split failed the regression screen.** All 48 grades and
72 checks completed unattended. Grounding false passes were whole **9/12** and
split **5/12**; split still missed **5/6 original full-review negatives**.
See [the results](results.md) and [machine-readable readout](results.json).
The protocol and setup files remain the original frozen preparation records.

## Question and design

Does a separate grounding assessment catch unsupported claims in full delivered
reviews that a whole-rubric assessment misses? Compare the same Sonnet 5 model,
full evidence, six unchanged rubric obligations and current Gauntlet prompt.

| Arm | Fresh checker histories per grade | Assigned criteria |
| --- | --- | --- |
| Whole | One | All six |
| Split | Two, sequential | Findings/recommendation 1–5; grounding 6 |

Each checker sees the same complete evidence snapshot and its assigned rubric
rows. Later checks receive no earlier judgments. No voting or adjudication is
added. There are eight cases, three repetitions, 48 separate grades, 72 checker
invocations and 288 criterion judgments. The finite order is in
[protocol.json](protocol.json); [whole.yaml](whole.yaml) and
[split.yaml](split.yaml) are ordinary grading recipes.

## Why this comparison

The [previous prompt/model comparison](../2026-09-10-repeatable-pr-release-validation.md#prompt-first-retry--2026-09-11)
found that both Sonnet and Opus continued to falsely pass the original full
reviews after the claim-audit prompt change. Increasing model strength alone
is already a negative result. The new interface lets us isolate assigning the
same grounding obligation to its own assessment while preserving full evidence.

Use the corrected September 11 eight-case manifest, SHA-256
`908e70cba4fb1bc7c575f8c6ff4bff1017b3884d4938bdf6a74733652f5e1b4b`.
The earlier storage-positive control was disputed and is excluded. All eight
cases have now been observed; none is described as fresh held-out evidence.
Expected labels and required reasons remain in the operator manifest, outside
all checker evidence.

The private prepared sources use neutral `case-01` through `case-08` names.
They contain exact copies of the frozen evidence and rubric, plus a synthetic
terminal fixture envelope accepted by retained grading. Its `finished_at`
records fixture freezing, not a new subject execution. Original completion
facts inside the evidence remain unchanged; missing completion is not invented.
A private receipt binds every original file and the complete preparation.
Generated availability metadata is identical between arms. The experiment
compares the two recipes through the new service; it does not pool these grades
with older direct-assessor results whose input transport differs.

## Operation

Run the six scheduled jobs through the installed appliance helper, in protocol
order. Each uses the listed eight source paths and its recipe. Each repetition
creates fresh grade IDs and histories. Run jobs and checks sequentially, with
600 seconds per checker and no automatic retry. The split arm has twice the
checker allowance per grade; report its additional time and cost explicitly.
The current retained adapter uses no extra report-grace allowance. Both arms
share that setting; the older diagnostic's 60-second grace is not attributed
to this comparison.

The ordinary command for one scheduled job is:

```sh
evals-appliance grade <eight-source-paths-in-scheduled-order> --grader <whole-or-split.yaml> --json
```

Exit 1 can be an expected semantic failure on a negative case. Preserve every
grade and inspect job/check disposition before advancing; an expected negative
is not an operational error. Stop unattended before the next job on unknown
provider usage, authentication/billing failure, evidence mutation or unconfirmed
cleanup. Preserve all completed and failed attempts; do not replace failures.
Other unavailable judgments remain explicit in the full scheduled denominator.
No setup, Coding-Agent or historical check scripts are executed.

Preparation is separate from live execution. Runtime revisions, recipe hashes,
source hashes and offline validation are frozen in the protocol and private
receipt before any invocation. A launch records the exact helper job and grade
IDs against each schedule entry. The finite schedule is the bound; this setup
does not introduce a new scheduler or alter campaign verdicts.

## Readout and progression

Primary: grounding false passes among the 12 expected negative judgments per
arm. Also report false failures among 12 positives, unclear/not-assessed counts,
all six criteria, supported reasons/citations, the credential-omission control,
first-report validity, repairs, latency, known cost and accounting completeness.
Compare matching case/repetition rows; preserve disagreement instead of voting.
A matching label with unsupported reasoning does not count as a correct result.

For a successful regression screen, split grading must correctly reject both
original full reviews on all repetitions, preserve the positive controls, and
match all expected criterion vectors with supported reasons. If both arms fail,
record the failure and use their retained judgments to design the next change.
This small observed corpus cannot establish general grader accuracy. A broader
qualification requires new independently frozen unseen cases.

## Results

The [results](results.md) preserve all six job identities, criterion outcomes,
reason-audit findings, costs and limitations. Estimated total cost was
**$6.3714226**, with complete usage coverage. All positive controls were
preserved, while explanations and citations still showed scoring defects.

The [frozen setup record](setup.json) preserves merged checks and local/native
input parity. Private launch commands, complete archives and criterion-level
audits remain with the experiment records. Final verification found all source
and retained grade files unchanged; cleanup and image-tag restoration completed.
