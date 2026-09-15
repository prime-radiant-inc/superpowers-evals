# Retained-run grading interface

**Status:** Draft for review. No runtime implementation is included.

## Purpose and agreed requirements

Extract grading so we can:

1. Grade a retained run again without repeating execution.
2. Swap or split the assessment implementation.
3. Preserve each criterion's judgment, evidence and previous results.

Normal operation must be unattended. Executable custom checkers and both
conversation-mode and legacy QA retained runs are in the first version.

The deliverable is a usable grading interface and history. It enables experiments
with better assessment; shipping it does not establish improved judge accuracy.
Ensemble selection, voting, automatic adjudication and release-decision policy
are subsequent grading implementations, not requirements of this extraction.

## Architecture

Quorum continues to own subject execution, the Gauntlet driver, capture,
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

Reuse an identical existing input snapshot when its content identity matches.
Each checker gets the same source evidence, its assigned criteria and its own
scratch directory. It does not receive another checker's judgments.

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
When a legacy record cannot establish completion, preserve unknown completion
and permit only judgments that the retained evidence supports.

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

Support the existing Markdown acceptance-criteria format. Extract its criteria
using the same interpretation as the Gauntlet assessor. Preserve each criterion's
full text and order. Assign IDs `criterion-001`, `criterion-002`, and so on,
scoped to the selected rubric's content digest. Thus an ordinal alone is never
treated as the identity of an obligation across changed rubrics.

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

Freeze recipe bytes, normalized configuration, rubric bytes and implementation
identity at admission. For an executable, resolve its path relative to the recipe,
record its executable bytes/hash, and snapshot any explicitly declared support
files through an optional `files` list on the check, resolved relative to the
recipe. Require custom implementations to declare the files that determine their
assessment behavior. Record interpreter/tool versions and selected non-secret
model/endpoint settings; a wrapper hash alone does not attest to all transitive
dependencies or a provider's served model.

The default recipe wraps the current full-rubric Gauntlet assessment. It preserves
the existing prompt, model selection and assessment allowance during extraction.
New recipes can change those choices explicitly. Selecting a new grading recipe
never changes the simulated-user driver configuration.

## Executable checker protocol

Ordinary executables are supported from the first version:

1. Quorum launches the resolved executable with no positional arguments.
2. `QUORUM_CHECK_INPUT` names a read-only JSON input file. It contains
   `schema_version`, `invocation_id`, `check_id`, `evidence_root`, the evidence
   inventory, rubric identity, assigned criterion objects, `config`, non-secret
   connection settings (model, API and endpoint when selected), and the absolute
   deadline. Paths are absolute at execution time; evidence references
   inside results are relative to the supplied evidence root.
3. The working directory is private writable scratch for this check. Files it
   writes there are retained as its artifacts. Sibling checker workspaces and
   prior judgments are not input paths.
4. Standard output contains exactly one JSON result object. Standard error is
   the diagnostic log. Quorum retains both, including malformed output.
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
| `evidence` | References containing an indexed relative `path` and optional exact `quote` |

Return exactly one row for every assigned criterion, with no duplicate or
unexpected IDs. `pass` and `fail` require nonempty observation, basis and evidence
references. `unclear` and `not_assessed` require an explanation of uncertainty or
missingness. Referenced paths must exist in the input inventory; supplied quotes
must occur in the referenced text. The orchestrator validates references but
does not claim this proves the checker's reasoning is correct or that a custom
checker actually read every reference.

Optional result fields follow the useful smevals vocabulary: `score` (finite,
0–1), `metrics` (finite numbers or booleans), `tags` (strings), `notes` and
`details`. Preserve them under their check identity. There is no implicit
last-score-wins, cross-check overwrite or numeric-score-to-verdict conversion.

Usage and execution metadata accompany the checker artifact record. A checker
that uses a provider records model, usage and pricing inputs through the existing
accounting types; unavailable usage is explicit. Optional metrics are not a
substitute for cost accounting. The protocol's optional `usage` field is
`{ value: TokenUsage | null, complete: boolean }`, validated against the existing
token-usage contract and linked to the selected checker/model.
Quorum derives costs using the selected pricing data and retains the raw usage
artifacts. Absent usage for a provider-backed check is unknown, never zero;
the Gauntlet adapter additionally reconciles its physical request journals.

### Gauntlet adapter

The built-in `gauntlet-assess` checker implements the same logical protocol.
It creates a private rubric containing the assigned criteria, starts the existing
assessment role with fresh history and the common evidence bundle, and maps
accepted rows back to their original criterion IDs. It retains Gauntlet's raw
result, event log, completion marker and usage/attempt journals.

Preserve the existing Gauntlet validation of criterion coverage, prior successful
evidence reads, completion digest, process status and physical request accounting.
Gauntlet's semantic exit 1 is translated by the adapter: a valid accepted failing
assessment is a successfully completed checker with failing criterion rows.

The parent role record must be per invocation rather than a singleton
`roles.assessment` slot. Reuse lifecycle logic through the extracted interface;
do not create a second copy of the assessment loop.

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
For initial run grading, declared driver and checker allowances must fit the
registered outer attempt limit; reject configurations that cannot fit before
execution starts. The existing outer deadline remains authoritative.

There are no automatic whole-grade retries. A new explicit invocation produces
another grade. Existing bounded provider retry/report-correction behavior may
remain inside an adapter, with every physical attempt retained and accounted.

Project only the selected checker's credentials and required runtime environment.
Do not pass subject credentials or the ambient host environment wholesale. Reuse
the existing registry and credential resolution. The Gauntlet adapter supports
its implemented provider routes; a custom executable can consume another
supported credential projection. Unsupported combinations fail preflight instead
of falling back to another provider. Apply existing pool limits to grading demand;
retained-run grading reserves no subject or simulated-user capacity.

Custom checkers are trusted local programs. Private working directories and
environment projection are not a sandbox. In containerized operation, mount
evidence read-only; in trusted local operation, check evidence digests after
execution and reject judgments against mutated input. Source directories are
never supplied as writable checker workspaces. Checks that execute subject code
must use the existing disposable container isolation without provider credentials.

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

The grading command exits 0 when all selected grades pass, 1 for determinate
failure with no indeterminate/refused inputs, and 2 if any input is refused or
indeterminate. Cancellation uses the normal signal exit convention and preserves
published results. No result requires a human adjudication action to let the
command finish.

Normal conversation runs use the default recipe through the extracted service.
Their initial grade is preserved with the run, and their existing verdict is a
compatibility projection of that grade plus current deterministic checks and
execution gates. `quorum run --grading-recipe <path>` selects a custom recipe for
a new conversation run; campaigns carry the equivalent optional `grading_recipe`
selection. Freeze resolved recipe contents and implementation identities in the
run/campaign configuration, rather than only a mutable pathname. It cannot change the driver's
model, prompt or credential. Changing an initial grade layout must preserve
publication and accounting compatibility for retained runs.

Add a neutral grading reference and summary for consumers of custom recipes.
The existing `gauntlet` layer and two-role accounting remain the compatibility
view for the default Gauntlet recipe. Custom-checker rows and costs are identified
as grading results; do not attribute them to a fictitious Gauntlet process or
select one checker's run ID to represent a whole split grade. Compose the normal
run's final verdict from the selected grade and existing execution/check gates.

For shared remote data, expose the grading operation through the installed
appliance helper using its existing job, credential, lock, status and cancellation
mechanisms. It calls the same grading service and writes to the configured grading
root. It neither reopens the source campaign nor creates another subject run.
The helper prepares the pinned checker implementations and recipe before admission.
This is an additional job type, not an independent operator script or controller.

Regraded results are visible through the grading readout. They do not silently
become the headline result of an earlier sealed campaign. Automatic release
recommendations and revised campaign comparison policies remain outside this
increment.

## Acceptance evidence

The implementation is complete only when these observable behaviors work through
the ordinary interfaces:

1. Regrade a retained conversation run twice. The subject launch count stays
   unchanged; both grades and the original verdict remain independently readable.
2. Regrade retained legacy QA and exported legacy payloads using the same recipe
   interface. Preserve available transcript/output/check evidence, original mode
   and any provenance limitations.
3. Replace the Gauntlet implementation with a fixture executable without changing
   grading orchestration. Exercise the real process/input/output contract.
4. Split a multi-criterion rubric across two checkers. Each receives only its
   assigned criteria, the same source evidence and no previous judge results.
   The final grade contains each original criterion exactly once.
5. Change a recipe, rubric or declared checker implementation. New identities are
   recorded; previous inputs and results remain available. Histories with
   different rubrics are not silently aligned by ordinal.
6. Reject wrong IDs, missing/duplicate criteria, malformed JSON, nonfinite or
   out-of-range scores and invalid evidence references. Distinguish valid semantic
   failure from process failure and preserve the rejected producer artifacts.
7. Exercise missing legacy artifacts, a checker crash, timeout and cancellation.
   Preserve independent results, unknown usage and a complete selected inventory
   without interactive prompts or restarting execution.
8. Verify that source runs and evidence snapshots remain unchanged, prior grades
   are not exposed to new checkers, and credentials stay scoped to their role.
9. Run the existing conversation lifecycle/accounting and actual Gauntlet CLI
   fixtures against the extracted default adapter. Existing default execution and
   verdict semantics must remain covered.
10. Demonstrate the helper-owned grading command against retained appliance
    evidence with a deterministic checker, including status, cancellation and
    readable history. This validates operator integration without model calls.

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
- [Six-case grading diagnostic](../../experiments/2026-09-10-assessor-triage.md).
- [Existing repeatable PR/release design](2026-09-10-repeatable-pr-release-validation-design.md).

This spec supersedes that earlier design's exclusion of retained-run regrading
for the three agreed requirements. It does not absorb its larger workload,
capacity or release-validation program. Implementation planning follows review
of this spec; no implementation plan or runtime changes are part of this draft.
