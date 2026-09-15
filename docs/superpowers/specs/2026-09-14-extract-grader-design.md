# Retained-run grading interface

**Status:** Reviewed design for implementation planning. No runtime implementation
is included.

## Purpose and agreed requirements

Extract grading so we can:

1. Grade a retained run again without repeating execution.
2. Swap or split the assessment implementation.
3. Preserve each criterion's judgment, evidence and previous results.

Normal operation must be unattended. Executable custom checkers and both
conversation-mode and legacy QA retained runs are in the first version.

The deliverable is an unattended loop: select retained evidence, grade it with
different recipes, and inspect each invocation's criterion judgments and evidence.
It enables experiments with better assessment; shipping it does not establish
improved judge accuracy. Some legacy evidence will be insufficient to judge
particular criteria, and another invocation of the same assessor may repeat the
same wrong judgment.

### First-version boundary

Keep the two retained-run adapters, shared Gauntlet adapter, executable protocol,
sequential criterion splitting, immutable grade history, CLI readout and appliance
grading command. Route the normal conversation runner's existing assessment
through the same service, preserving its current configuration and behavior.
A small additive Gauntlet result-format change preserves the structured criterion
fields its assessor already validates; it does not change the driver or prompt.

Defer custom recipes for initial live runs and campaigns, campaign credential and
capacity changes, new campaign verdict projections, snapshot deduplication, and
checker dependency packaging. Ensemble selection, voting, automatic adjudication
and release-decision policy also remain outside this extraction.

## Architecture

quorum continues to own subject execution, the Gauntlet driver, capture,
deterministic execution checks, campaign ownership and publication. Extract the
current conversation assessor behind a shared grading service.

The service receives retained evidence and a grading recipe, invokes checkers,
validates their results and publishes a new grade. The normal conversation runner
and the retained-run grading command use that same service. Legacy QA execution
keeps its existing behavior; its retained artifacts enter through an adapter.

| Unit | Responsibility |
| --- | --- |
| Retained-run adapter | Resolve observed run facts and prepare a versioned evidence input |
| Grading recipe | Name the rubric, criterion assignments and checker configuration |
| Grading service | Own finite invocation, result validation and grade publication |
| Checker | Assess its assigned criteria and emit structured results |
| Grade | Preserve this invocation's inputs, judgments, evidence and accounting |

Implement the service and contracts in TypeScript on the repository's supported
Bun version. Adopt smevals' executable-checker concept without introducing its
Python engine as a dependency. Reuse quorum's process, credential, accounting and
publication primitives where their semantics fit. There is one grading service
and no additional scheduler or background service.

```text
retained evidence + rubric -> configured checkers -> new grade
```

## Retained inputs

### Common evidence bundle

Both adapters produce the same logical input:

- Source run identity and observed execution provenance, including original mode.
- An inventory of retained evidence files with relative paths, sizes and hashes.
- Available completion facts, transcript coverage and recorded check results.
- Explicit missingness and provenance limitations.
- The exact rubric selected for this grading invocation.

Regrading evidence lives in an immutable input snapshot outside the original run.
For a new run's initial grade, the private attempt's captured evidence supplies
the snapshot and is published with that run.
Checkers receive its evidence root and index. They do not receive the complete
original run directory, credential home, previous grades or prior judge reports.
The storage layer retains source references for tracing results back to the run.
Location is a locator; recorded content identity establishes which bytes were used.

Each regrade retains its own input snapshot; the first version does not deduplicate
snapshots. Each checker gets the same source evidence, its assigned criteria and
its own scratch directory. It does not receive another checker's judgments.

### Conversation adapter

Use the existing indexed `evidence/` bundle and retained
`conversation-input/rubric.md`. Preserve native logs, normalized trajectory,
visible exchange, delivered files, completion and deterministic check records.
Validate existing artifact hashes when the source has an authenticated manifest.

The normal runner prepares this input after capture and post-checks, before
invoking the grading service. A grading error cannot erase an independently
retained subject completion or deterministic result.

### Legacy QA adapter

Support retained legacy run directories and the run payloads produced by the
existing export format. Map the available `trajectory.json`, Coding-Agent
session logs, `coding-agent-workdir/` output and recorded deterministic checks
into the common evidence bundle.

Import structured identity and check records from `verdict.json`; do not expose
its Gauntlet verdict, reasoning or final status as grading evidence. Raw
Gauntlet-Agent logs can mix driving observations with self-grading. Version one
does not index those logs wholesale. Prefer Coding-Agent sources and delivered
artifacts; missing observations remain explicit rather than being replaced with
an earlier assessor's interpretation. Preserve original judge artifacts outside
the new checker's input for historical inspection.

Retain Git evidence when it is self-contained and needed by the selected
criteria. Do not follow a retained worktree link into an unrelated live checkout.
Dependency trees, external links and omitted logs are not reconstructed by
running setup, provisioning tools or restarting the Coding-Agent.

An old run lacking authenticated hashes can still be imported. Hash its current
bytes and record that the snapshot binds the bytes observed at import, not a
verified reconstruction of the original execution. A legacy run without a
conversation endpoint does not acquire a synthetic `completed` endpoint.

### Availability and source selection

Only terminal retained sources are eligible for a grading request. Use the
existing published attempt facts for campaigns and final run records for direct
runs; do not grade an active workspace as though it were retained evidence.
Terminal means execution has ended, not that the subject completed its task.
For timed-out, failed or legacy runs, preserve incomplete or unknown subject
completion and permit only judgments that the retained evidence supports.

Missing evidence affects the criteria that need it. A complete delivered review
omitting a required finding can fail that criterion; a missing delivered review
does not establish the same failure. The checker must distinguish the two.

Regrading never calls setup, launches a Coding-Agent or reruns the old
`checks.sh`. Existing check results are historical measurements. A custom
checker may perform a new measurement on a disposable copy of retained output;
that measurement belongs to the new grade. It must not modify the evidence
snapshot or inherit judge credentials into generated-code execution.

## Rubrics and criterion identity

A recipe selects either the retained rubric or an explicit rubric file.
If no retained rubric exists, an explicit file is required before admission.
Never silently substitute the current scenario's `story.md` for historical
rubric bytes. Missing configuration produces a terminal diagnostic, not an
interactive prompt.

Support Gauntlet's story-card Markdown format: `id` and `title` frontmatter and
at least one nonempty item under `## Acceptance Criteria`. Validate it before
provider work using the same interpretation as the assessor, including wrapped
criterion lines. Preserve full text and order. Assign IDs `criterion-001`,
`criterion-002`, and so on, scoped to the rubric's digest. An empty rubric is
invalid; an ordinal alone never identifies an obligation across changed rubrics.

Store both the original rubric bytes and the normalized criterion table. Changing
the rubric produces a new rubric identity. A grader comparison may align rows
automatically only when rubric identity and criterion ID agree; other comparisons
show the text and remain explicitly unmatched.

## Grading recipes

A YAML recipe has a schema version, name, rubric source and ordered checks.
Each check declares a unique ID, checker, assigned criterion IDs, finite timeout,
optional credential reference and checker-specific JSON configuration.

Illustrative split of the existing six-criterion code-review rubric:

```yaml
schema_version: 1
name: code-review-split
rubric: retained
checks:
  - id: required-findings
    checker: gauntlet-assess
    criteria:
      - criterion-001
      - criterion-002
      - criterion-003
      - criterion-004
      - criterion-005
    credential: sonnet5
    timeout_seconds: 300
    config: {}
  - id: grounding
    checker: ./checkers/grounding
    criteria: [criterion-006]
    credential: sonnet5
    timeout_seconds: 300
    config:
      prompt: Assess grounding across the entire delivered review.
```

The example's budgets are configuration examples, not empirically qualified
defaults. A recipe can put all criteria in one check or partition them across
several checks. In version one, each rubric criterion must be assigned exactly
once. Reject missing, duplicate or unknown assignments before launching checkers.
Separate recipes can independently grade the same criteria on the same run.
An executable may internally implement an ensemble while returning one result
per assigned criterion; quorum does not supply a voting rule in this version.

Checkers run in recipe order, sequentially within a grade. A failed check does
not skip unrelated later checks. There is no cross-check artifact dependency
language in this increment; an implementation needing extraction and rendering
can own that sequence inside one executable.

Freeze recipe bytes, normalized configuration and rubric bytes at admission.
Resolve an executable relative to the recipe and retain its bytes/hash, resolved
path and source revision when available. Record the built-in adapter revision,
runtime version and selected non-secret model/endpoint settings. Verify that the
executable still matches its recorded hash when invoking it.

Install checker dependencies in the chosen runtime before invoking grading.
The interface does not collect or package transitive dependencies. Record this
provenance limitation: retaining a launcher identifies those bytes, but does not
establish that its imports, external tools or a provider's model are unchanged.

The default recipe wraps the current full-rubric Gauntlet assessment. It preserves
the existing rubric bytes, prompt, model selection and assessment allowance during
extraction. Retained-run recipes can change those choices explicitly. The normal
runner keeps its current configuration; custom recipe selection for initial live
grading is deferred.

## Executable checker protocol

Ordinary executables are supported from the first version:

1. quorum launches the resolved executable with no positional arguments.
2. `QUORUM_CHECK_INPUT` names a read-only JSON input file. It contains
   `schema_version`, `invocation_id`, `check_id`, `evidence_root`, the evidence
   inventory, rubric identity, assigned criterion objects, `config`, non-secret
   connection settings (model, API and endpoint when selected), and the absolute
   deadline. Input paths are absolute at execution time; result references use
   the relative paths defined below.
3. The working directory is this check's private `artifacts/` directory. Files
   written there are retained and indexed after its processes settle. Sibling
   checker workspaces and prior judgments are not input paths.
4. Standard output contains exactly one JSON result object. Standard error is
   the diagnostic log. quorum retains both, including malformed output.
5. Exit zero means the checker completed its protocol successfully. Semantic
   failure is expressed in criterion results, not the process exit code.
   Nonzero exit, a signal or invalid output is a checker execution failure.

Required result fields are `schema_version`, `invocation_id`, `check_id` and
`criteria`. Each criterion row has:

| Field | Meaning |
| --- | --- |
| `criterion_id` | Exactly one of this check's assigned IDs |
| `verdict` | `pass`, `fail`, `unclear`, or `not_assessed` |
| `observation` | What the retained evidence establishes |
| `basis` | Why it supports the judgment against this obligation |
| `limitations` | Contrary evidence, missing context or the reason assessment was unavailable |
| `evidence` | References with `kind: input \| artifact`, a relative `path` and optional exact `quote` |

Return exactly one row for every assigned criterion, with no duplicate or
unexpected IDs. `pass` and `fail` require nonempty observation, basis and evidence
references. `unclear` and `not_assessed` require an explanation of uncertainty or
missingness. Each reference must resolve in the inventory selected by its kind;
supplied quotes must occur in the referenced text.

An `input` reference resolves within the immutable evidence inventory. An
`artifact` reference resolves within this invocation's own retained `artifacts/`
inventory, allowing a checker to cite a new measurement such as `test-output.txt`.
Rows relying on a new measurement cite both the measured input and its result.
Only contained regular files may be referenced; traversal, symlinks and sibling
checker artifacts are refused. Artifact references do not add files to later
checkers' input. Validation establishes reference integrity, not reasoning
correctness or proof that a custom checker read every cited file.

Optional result fields follow the useful smevals vocabulary: `score` (finite,
0–1), `metrics` (finite numbers or booleans), `tags` (strings), `notes` and
`details`. Preserve them under their check identity. There is no implicit
last-score-wins, cross-check overwrite or numeric-score-to-verdict conversion.

Usage and execution metadata accompany the checker artifact record. The optional
`usage` field is `{ value: TokenUsage | null, complete: boolean }`, using the
existing normalized token-usage contract, including its cost estimate and pricing
provenance. This is an accounting result, not a raw provider response. Retain
available supporting usage artifacts. Custom-checker accounting is labeled as
checker-reported; absent provider usage is unknown, never zero. Optional metrics
do not substitute for accounting.

The Gauntlet adapter retains its existing pricing path and reconciliation against
physical request journals. This extraction adds no new pricing engine and does
not require custom executables to implement Gauntlet's journal format.

### Gauntlet adapter

The built-in `gauntlet-assess` checker implements the same logical protocol.
For a split recipe it preserves rubric metadata and shared description while
including only assigned criteria in original order. Reparse the generated card
and verify its exact criterion table before launch. The default recipe uses the
original rubric bytes. Give each invocation a valid Gauntlet run ID matching the
card ID, start fresh history, and map accepted rows back to original criterion IDs.
Retain the raw result, event log, completion marker and usage/attempt journals.

Gauntlet currently collapses `observation`, `basis`, `limitations` and `references`
into each result row's `evidence` string. Preserve those already-validated fields
additively in its assessment `result.json`, alongside the existing string. The
completion digest then covers the structured fields too. Pin a Gauntlet revision
with this output contract and refuse unsupported builds before provider work.
The adapter reads these fields directly from the authenticated raw result before
the existing quorum compatibility schema can strip them. It does not parse the
prose string or reconstruct accepted judgments from arbitrary logged tool calls.
Older source runs remain usable: regrading invokes the updated assessor.

Preserve the existing Gauntlet validation of criterion coverage, prior successful
evidence reads, completion digest, process status and physical request accounting.
Gauntlet's semantic exit 1 is translated by the adapter: a valid accepted failing
assessment is a successfully completed checker with failing criterion rows.

Each retained-run checker invocation owns its lifecycle record, so later checkers
cannot overwrite an earlier assessment. Reuse the current lifecycle logic through
the extracted interface. The normal runner continues to expose its existing
`roles.assessment` record for its one default assessment.

## Unattended execution and credentials

Validate source selection, rubric, recipe, executable availability, credential
selection and finite timeouts before starting provider work. Use explicit paths
and existing credentials; do not initiate browser login or request interactive
answers while a grading request runs.

The parent owns deadlines and cancellation. It records each check as completed,
errored, timed out, cancelled or not started, terminates owned processes, and
publishes the terminal grade. An unsuccessful checker supplies no accepted
judgments; parent-generated `not_assessed` rows preserve its assigned criterion
inventory. Independent checks continue unless the request is cancelled or an
existing authentication, billing, ownership or host stop condition applies.
Executables receive closed standard input and no interactive terminal. Track and
terminate their owned process group, with bounded escalation after timeout or
cancellation; killing only a launcher can leave descendants running or pipes open.
Accept artifacts only after process cleanup. Failed cleanup stops further checks
and remains an execution error, even if the launcher printed a valid result.
Initial run grading retains the existing assessment allowance and outer attempt
deadline. Retained-run grading uses the recipe's finite per-check deadlines;
sequential execution needs no campaign admission or capacity changes.

There are no automatic whole-grade retries. A new explicit invocation produces
another grade. Existing bounded provider retry/report-correction behavior may
remain inside an adapter, with every physical attempt retained and accounted.

Project only the selected checker's credentials and required runtime environment.
Do not pass subject credentials or the ambient host environment wholesale. Reuse
the existing registry and credential resolution. The Gauntlet adapter and custom
executables use supported credential projections; unsupported combinations fail
preflight. The appliance command uses its existing host lock and grading-only
credentials. It launches no subject or simulated user and does not enter campaign
scheduling.

Custom checkers are trusted local programs. Private working directories and
environment projection are not a sandbox. In containerized operation, mount
evidence read-only; in trusted local operation, check evidence digests after each
checker. Mutation rejects that check's judgments and stops grading that snapshot.
Source directories are never supplied as writable checker workspaces. Checks that
execute subject code must use existing disposable container isolation without
provider credentials.
Custom checkers own that measurement setup; the grading interface adds no new
subject-code execution or sandbox API.

## Grade records and history

Every invocation allocates a unique grade ID before its first checker starts.
Store regrades under a separate configured grading root, outside sealed run trees.
For an initial conversation grade, use the private run's `grading/<grade-id>/`
directory before attempt publication. It becomes immutable with the published run.
Both locations use the same format; no later invocation writes into the run tree.
Keep an immutable input snapshot plus a directory per invocation containing:

```text
<grade-id>/
  request.json         # frozen source, recipe and input identities
  recipe.yaml
  rubric.md
  checks/<check-id>/   # input, stdout/stderr, accepted result and artifacts
  grade.json          # terminal normalized result, completion and accounting
  grade.md            # human-readable rendering of the same result
```

`request.json` makes an allocated but interrupted invocation discoverable.
Publish `grade.json` atomically as the terminal marker after checker evidence is
settled. A hard crash can leave an allocated invocation without a terminal marker;
readers report it as incomplete. They never reuse its grade ID, accept partial
JSON or select an older successful grade as its replacement. Version one does
not resume incomplete invocations.

The normalized grade records source provenance, evidence/rubric/recipe identities,
each checker identity/configuration and completion, every criterion row, and
actor-specific known cost and missing usage. Grade identity changes on every
invocation even when all inputs are identical. Completion does not imply complete
cost coverage. Partial accounting cannot erase supported judgments.

The grade's summary is derived from its criterion table: any accepted `fail`
makes it `fail`; all criteria passing makes it `pass`; otherwise it is
`indeterminate`. Always show assessed and unassessed coverage alongside the
summary. This grade describes the selected rubric; it does not replace the
original run's execution status or existing deterministic-check composition.

Original `verdict.json`, manifests, campaign reports and previous grades remain
unchanged. An existing legacy grade lacking criterion rows is retained as such;
the adapter never invents those rows. New grading spend belongs to the new grade,
with history views showing total known spend across invocations separately from
the selected result. Never count repeated grading as additional subject samples.

## User interface and integration

The ordinary CLI exposes:

```text
quorum grade <run-path...> --grader <recipe-path> [--grades-root <path>]
quorum grades <run-path> [--grades-root <path>] [--json]
quorum show <grade-path> [--json]
```

Targets are exact retained paths, not a mutable latest-run or prefix selector.
Several explicitly named runs support corpus iteration with one recipe. Resolve
and record the selected inventory before work begins; process it sequentially
initially. Record a terminal disposition for each selected run, including refused
inputs, and continue after ordinary run/checker failures. Repeating the command
creates new invocations without deleting or hiding old ones.

`grades` lists history with recipe and rubric identities, criterion results,
execution availability, timestamps and costs. For matching rubric identities it
shows criterion changes between invocations. Different rubrics remain labeled
separately. `show` renders the exact selected grade and evidence links. Discovery
must handle two source directories with the same basename without combining them;
use the recorded source identity and evidence digest, not the basename alone.

The grading command exits 0 when all criteria pass and all checks complete; 1
when all checks complete, every criterion resolves to pass/fail, and at least one
fails; and 2 for any refused input, checker execution failure, or `unclear` or
`not_assessed` criterion. Exit 2 takes precedence even when the behavioral summary
is `fail`: one supported failure must not hide another checker's timeout.
Accounting completeness is reported separately and does not change these codes.
Cancellation uses the normal signal convention and preserves published results.
No result requires human adjudication for the command to finish.

Normal conversation runs use the default recipe through the extracted service.
Preserve the initial grade with the run and continue feeding the adapter's
accepted Gauntlet result into the existing verdict composer and accounting path.
Keep current execution/check gates and failure precedence. This requires no
custom-recipe CLI flag for live runs, campaign schema change or neutral campaign
verdict layer. The default adapter must preserve the current published artifact
paths consumed by campaign readers.

History discovery reads the selected run's initial `grading/` directory and the
configured regrade root. Retained-run custom results and costs live in their own
grade records. They are not projected into historical Gauntlet layers or counted
as additional subject samples.

For shared remote data, expose the grading operation through the installed
appliance helper using its existing job, credential, lock, status and cancellation
mechanisms. It calls the same grading service and writes to the configured grading
root. It neither reopens the source campaign nor creates another subject run.
Extend the helper with a grading job that binds exact retained inputs, recipe and
available checker implementations. Its current live credential scope requires a
Coding-Agent, so add an explicit grading scope containing only the selected checker
credentials, with no subject identity or OAuth mounts. A deterministic recipe
needs no credential bundle. Reuse the host locks and verified-container lifecycle;
do not manufacture a subject selection to enter the existing live-run path.
Dependencies must already exist in the prepared runtime; refuse unavailable
implementations. This bounded helper extension changes no campaign registration,
resource policy or report publication and adds no checker deployment system.

Regraded results are visible through the grading readout. They do not silently
become the headline result of an earlier sealed campaign. Automatic release
recommendations and revised campaign comparison policies remain outside this
increment.

## Acceptance evidence

The primary demonstration uses retained conversation, legacy QA and exported
legacy inputs. Grade each with the existing Gauntlet assessor and with a split
recipe containing a custom executable. Both invocations must remain readable,
with each criterion's judgment and evidence, while the subject launch count stays
unchanged and the original run files retain their hashes. Use the actual Gauntlet
CLI with the existing loopback model fixtures; this demonstration needs no paid
model calls.

Additional acceptance checks cover the contract and unattended operation:

1. Split a multi-criterion rubric across two checkers. Each receives its assigned
   criteria, the same source evidence and no prior judge results. Every original
   criterion appears exactly once, and swapping an executable changes no
   orchestration code.
2. Change a recipe, rubric or executable. Record the new identities and preserve
   previous inputs and results. Different rubrics are not aligned by ordinal;
   executable provenance does not claim frozen transitive dependencies.
3. Reject wrong IDs, missing/duplicate criteria, malformed JSON, nonfinite or
   out-of-range scores and invalid evidence references. Distinguish valid semantic
   failure from process failure and preserve the rejected producer artifacts.
   Exercise a custom measurement citing its input and generated log; reject a
   citation into a sibling checker's artifacts.
4. Exercise missing legacy artifacts, a checker crash, timeout and cancellation.
   Preserve independent results, unknown completion/usage and a complete selected
   inventory without interactive prompts or restarting execution. Distinguish
   unavailable evidence from a supported behavioral failure.
   Cover a launcher whose descendant outlives it, and a supported failure beside
   a timed-out checker: retain the failure and exit 2 with incomplete coverage.
5. Verify that source runs and evidence snapshots remain unchanged, prior grades
   are not exposed to new checkers, and credentials stay scoped to their role.
6. Run the existing conversation lifecycle/accounting and actual Gauntlet CLI
   fixtures against the extracted default adapter. Existing default execution and
   verdict semantics must remain covered.
   Verify structured fields survive Gauntlet publication and adapter import,
   including existing report repair. Reparse split rubrics to check full criterion
   text/order and shared context; reject empty rubrics before provider work.
7. Demonstrate the helper-owned grading command against retained appliance
   evidence with a deterministic checker, including status, cancellation and
   readable history. This validates operator integration without model calls.
   Also test its credentialed path with fixture credentials and a loopback provider;
   confirm the selected checker receives its key and no subject material.

Portable tests, typecheck, lint and scenario validation remain required. A later
paid semantic comparison can use the retained full-review failures, supported
rewrites and independently authored controls. Its purpose is to qualify a grading
implementation; it is not evidence supplied by this interface extraction itself.

## Source anchors and scope relationship

- [Current conversation runner](../../../src/runner/conversation.ts) and
  [role lifecycle](../../../src/runner/gauntlet-role.ts).
- [Current verdict contracts](../../../src/contracts/verdict.ts) and
  [composer](../../../src/composer.ts).
- [Legacy export payload](../../../src/export-runs/index.ts) and
  [attempt manifest](../../../src/runner/manifest.ts).
- [Appliance job and credential contracts](../../../src/appliance/types.ts) and
  [credential projection](../../../src/appliance/credential-scope.ts).
- [Six-case grading diagnostic](../../experiments/2026-09-10-assessor-triage.md).
- [Existing repeatable PR/release design](2026-09-10-repeatable-pr-release-validation-design.md).

This spec supersedes that earlier design's exclusion of retained-run regrading
for the three agreed requirements. It does not absorb its larger workload,
capacity or release-validation program. Implementation planning follows review
of this spec; no implementation plan or runtime changes are part of this draft.
