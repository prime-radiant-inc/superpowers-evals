# Retained-run Grading Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Work inline unless the user requests delegation.

**Goal:** Regrade retained conversation and legacy runs with interchangeable or split checkers, retaining each invocation's criterion judgments and evidence, through unattended local and appliance commands.

**Architecture:** A shared TypeScript grading service consumes a frozen evidence snapshot and recipe, invokes sequential checkers, and publishes an immutable grade. The existing Gauntlet assessor is one adapter; ordinary executables are another. The normal conversation runner uses the same default adapter while preserving its existing verdict, artifact paths and accounting behavior.

**Tech Stack:** Bun, TypeScript, zod 3, YAML, Commander, existing obol accounting, existing Gauntlet CLI and appliance/container helpers. quorum requires Bun >=1.3.13; the current Gauntlet checkout requires >=1.3.14, so use >=1.3.14 for cross-repository qualification.

**Spec:** [Reviewed retained-run grading design](../specs/2026-09-14-extract-grader-design.md).

## Global Constraints

- “Normal operation must be unattended.”
- “Executable custom checkers and both conversation-mode and legacy QA retained runs are in the first version.”
- “Regrading never calls setup, launches a Coding-Agent or reruns the old `checks.sh`.”
- “There is one grading service and no additional scheduler or background service.”
- “Partial accounting cannot erase supported judgments.”
- Preserve original runs, previous grades, sealed campaign reports, default driver settings and existing default verdict precedence.
- Defer custom recipes for initial live runs/campaigns, campaign credential/capacity changes, snapshot deduplication, dependency packaging and adjudication policy.
- Use lowercase `quorum` in code, CLI paths and inline prose. Keep Gauntlet, Gauntlet-Agent and Coding-Agent identities distinct.
- Runtime code belongs in `src/` and test fixtures in `test/`, never under `docs/`.
- Use `bun run test <files>` in quorum: its wrapper isolates temporary directories. Paid model calls and subject executions are unnecessary for qualification here.
- Shared appliance operation uses the installed helper. Preserve its exact-container cancellation, scoped credentials and host locks.

---

## Repository boundaries and delivery order

The plan covers one feature with a small prerequisite in Gauntlet. Execute tasks in order; each task has its own test and commit boundary.

| Milestone | Tasks | Usable result |
| --- | --- | --- |
| Producer contract | 1 | Gauntlet preserves structured criterion results and exposes an offline contract probe |
| Retained grading | 2–6 | Local grading, executable and Gauntlet adapters, immutable history and CLI |
| Default runner extraction | 7 | Conversation runs use the same service with existing behavior |
| Appliance operation | 8–9 | Grading-only credentials, retained evidence mounts and helper-owned jobs |
| Qualification | 10 | End-to-end acceptance evidence and operator documentation |

At planning time, the quorum worktree is `/Users/drewritter/.paseo/worktrees/1miz249l/extract-grader`, branch `spec/extract-grader`, reviewed spec commit `381ef603`. The inspected Gauntlet checkout is `/Users/drewritter/prime-rad/gauntlet`, baseline `25a2e3e00431f8d8eb63781162ccb974d43d5405`.

Before execution, use the worktree skill to create or select isolated implementation branches in both repositories. Read each checkout's applicable instructions and preserve existing untracked files. All paths below are repository-relative; **G:** means the Gauntlet implementation checkout, **Q:** means quorum. Do not import source through a developer's absolute sibling path in production code.

Task 1 must land in the Gauntlet revision used by the helper before remote grading is enabled. A small offline `gauntlet assess-contract` command establishes support for structured results without a provider call. It returns exactly `{ "schema_version": 1, "structured_criteria": true }`; this is a fixed protocol probe, not a plugin or capability registry.

## File and interface map

| Files to create in Q | Responsibility |
| --- | --- |
| `src/contracts/grading.ts` | Versioned request, result, evidence, recipe and grade schemas/types |
| `src/grading/rubric.ts`, `src/grading/recipe.ts` | Parse rubric, bind assignments and freeze recipe/implementation identity |
| `src/grading/files.ts`, `src/grading/store.ts` | Regular-file inventories, immutable snapshots and grade publication |
| `src/grading/input.ts`, `src/grading/legacy-input.ts` | Conversation/direct/exported legacy input preparation |
| `src/grading/process.ts`, `src/grading/executable.ts` | Owned subprocess lifecycle and executable JSON protocol |
| `src/grading/validate.ts` | Assignment, result and evidence-reference acceptance |
| `src/grading/credentials.ts` | Per-check non-secret connection settings and private environment projection |
| `src/grading/gauntlet.ts`, `src/grading/gauntlet-accounting.ts` | Existing assessor invocation and accounting adaptation |
| `src/grading/service.ts` | Sequential orchestration and terminal results |
| `src/grading/history.ts`, `src/cli/render-grade.ts`, `src/cli/grade.ts` | History, rendering and CLI actions |
| `src/appliance/grading.ts`, `src/appliance/grading-credentials.ts` | Grading job dispatch and grading-only credential material |
| `test/grading-fixture.ts` | Small retained-run, rubric and executable fixtures |

Modify existing integration files only where tasks name them. The dashboard, campaign scheduler and campaign report schemas are outside this plan.

### Shared contracts

Task 2 defines the following names in `src/contracts/grading.ts`. Use zod schemas at disk/process boundaries and inferred types matching these shapes. `TokenUsage` is the existing type from `src/contracts/economics.ts`; `CheckRecord` and `GauntletRoleRecord` remain the existing contracts.

```ts
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type CriterionVerdict = 'pass' | 'fail' | 'unclear' | 'not_assessed';
type GradeSummary = 'pass' | 'fail' | 'indeterminate';
type EvidenceFile = { path: string; size: number; sha256: string };
type EvidenceRef = { kind: 'input' | 'artifact'; path: string; quote?: string };
type Criterion = { criterion_id: string; text: string };
type CriterionResult = {
  criterion_id: string;
  verdict: CriterionVerdict;
  observation: string;
  basis: string;
  limitations: string;
  evidence: EvidenceRef[];
};
type CheckerUsage = { value: TokenUsage | null; complete: boolean };
type CheckerResult = {
  schema_version: 1;
  invocation_id: string;
  check_id: string;
  criteria: CriterionResult[];
  score?: number;
  metrics?: Record<string, number | boolean>;
  tags?: string[];
  notes?: string;
  details?: Json;
  usage?: CheckerUsage;
};
type RecipeCheck = {
  id: string;
  checker: string;
  criteria: string[];
  timeout_seconds: number;
  credential?: string;
  config?: Record<string, Json>;
};
type Recipe = {
  schema_version: 1;
  name: string;
  rubric: string; // 'retained' or a path relative to the recipe
  checks: RecipeCheck[];
};
type Rubric = {
  sha256: string;
  raw: string;
  card_id: string;
  title: string;
  description: string;
  criteria: Criterion[];
};
type SourceRef = {
  key: string;
  path: string;
  run_id: string | null;
  mode: 'conversation' | 'legacy';
};
type GradingInput = {
  source: SourceRef;
  root: string; // runtime absolute evidence path
  sha256: string;
  files: EvidenceFile[];
  completion: 'completed' | 'incomplete' | 'unknown';
  checks: CheckRecord[];
  limitations: string[];
  provenance: Record<string, Json>;
};
type CheckerInput = {
  schema_version: 1;
  invocation_id: string;
  check_id: string;
  evidence_root: string;
  inventory: EvidenceFile[];
  rubric_sha256: string;
  criteria: Criterion[];
  config: Record<string, Json>;
  connection: { model: string; api: string; endpoint: string | null } | null;
  deadline_at_ms: number;
};
type CheckerExecution = {
  check_id: string;
  status: 'completed' | 'errored' | 'timed_out' | 'cancelled' | 'not_started';
  result: CheckerResult | null;
  usage: CheckerUsage;
  accounting_source: 'gauntlet-journal' | 'checker-reported' | 'none';
  artifacts: EvidenceFile[];
  error: string | null;
  cleanup_complete: boolean;
};
type GradeRecord = {
  schema_version: 1;
  grade_id: string;
  source: SourceRef | null;
  source_path: string;
  created_at: string;
  finished_at: string;
  status: 'completed' | 'refused' | 'cancelled';
  request_sha256: string;
  checks: CheckerExecution[];
  criteria: CriterionResult[];
  summary: GradeSummary;
  error: string | null;
};
type GradeAllocation = { gradeId: string; gradeDir: string; sourcePath: string };
type CheckerImplementation = {
  check_id: string;
  kind: 'gauntlet-assess' | 'executable';
  path: string;
  sha256: string;
  source_revision: string | null;
  runtime_version: string;
};
type PreparedGrade = {
  allocation: GradeAllocation;
  input: GradingInput;
  rubric: Rubric;
  recipe: Recipe;
  recipePath: string | null; // null for the internally constructed default
  recipeBytes: string;
  implementations: CheckerImplementation[];
};
```

`request.json` stores the complete frozen non-secret recipe/configuration, rubric/criterion table, source provenance, evidence manifest/digest and implementation identities. `GradeRecord.request_sha256` binds that file. `source` is null only for a refused source whose identity could not be established. Refusal before rubric parsing has an empty criterion list and an explicit error; it can never pass. Use relative stored paths for evidence/artifact locations and resolve them to absolute paths only when constructing a checker input.

The fixtures in Task 2 export:

```ts
type GradingFixture = {
  root: string; runDir: string; gradesRoot: string;
  rubricPath: string; recipePath: string; checkerPath: string;
  cleanup(): void;
};
function createGradingFixture(): GradingFixture;
```

Create the fixture with `mkdtempSync(join(tmpdir(), 'grading-'))`. Write a terminal legacy `verdict.json` with schema 1, identity, checks `[]`, null Gauntlet/economics/error, and a fixed finish timestamp; `coding-agent-workdir/review.txt` containing `Known defect identified`; a story-card rubric with two criteria; and a YAML recipe pointing to that explicit rubric and a checker under `checkers/`. Its synchronous `cleanup()` calls `removeTree(root)` from `src/remove-tree.ts`. Tests that create descendants must settle those processes before cleanup.

## Task 1: Preserve Gauntlet's accepted structured report

**Files:** G: modify `src/types.ts`, `src/assessment/report.ts`, `src/cli/args.ts`, `src/index.ts`; create `src/assessment/contract.ts`; test `test/assessment/report.test.ts`, `test/assessment/completion.test.ts`, `test/assessment/assess.test.ts`, `test/cli/args.test.ts`.

**Interfaces:** Existing `parseAssessmentReport`, `publishAssessment` and `parseArgs`; produce additive structured criterion fields and `gauntlet assess-contract` protocol version 1. Existing QA results may omit the new fields.

- [ ] Add a regression to the existing report tests, using their `submission`, `acceptanceCriteria` and `exposedEvidencePaths` fixtures:

  ```ts
  const submitted = submission(['pass']);
  const parsed = parseAssessmentReport(
    submitted, [acceptanceCriteria[0]], exposedEvidencePaths,
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error(parsed.reason);
  expect(parsed.value.criteria[0]).toMatchObject(submitted.criteria[0]);
  expect(parsed.value.criteria[0].evidence).toContain('Observation:');
  ```

- [ ] Run `bun test test/assessment/report.test.ts`; confirm failure because the structured fields are absent. Add repaired-report and completion tests proving the same fields survive publication and are covered by `accepted_report_sha256`.
- [ ] Extend `CriterionVerdict` with optional structured fields for compatibility; require them in the assessment-specific result type. Retain the existing `evidence` string. After validation in `parseAssessmentReport`, construct each row as:

  ```ts
  criteria.push({
    criterion: acceptanceCriteria[i],
    verdict: submission.verdict,
    evidence,
    observation: submission.observation,
    basis: submission.basis,
    limitations: submission.limitations,
    references: [...submission.references],
  });
  ```

  Here `submission` is the already-validated `AssessmentCriterionSubmission`. Preserve the current repair path, prompt and semantic status derivation. Update exact-shape assertions to include the additive fields, without weakening invalid-report tests.
- [ ] Add the credential-free `assess-contract` parse/dispatch branch. Its output comes from one constant in `src/assessment/contract.ts`:

  ```ts
  export const ASSESSMENT_CONTRACT = {
    schema_version: 1,
    structured_criteria: true,
  } as const;
  ```

  The command rejects extra arguments, prints only that JSON, and creates no result directory/client. Test the actual CLI with no provider environment; require exit 0 and this exact object.
- [ ] Run `bun test test/assessment/report.test.ts test/assessment/completion.test.ts test/assessment/assess.test.ts test/cli/args.test.ts` and `bun run typecheck`. Commit as `Preserve structured assessment criteria`. Record the resulting revision for Task 10.

## Task 2: Define the grading contracts and rubric/recipe binding

**Files:** Q: create `src/contracts/grading.ts`, `src/grading/rubric.ts`, `src/grading/recipe.ts`, `test/grading-contracts.test.ts`, `test/grading-recipe.test.ts`, `test/grading-fixture.ts`.

**Interfaces:** Produce the shared types above and:

```ts
function parseRubric(raw: string): Rubric;
function splitRubric(rubric: Rubric, criterionIds: readonly string[]): string;
function loadRecipe(path: string): Recipe;
function validateAssignments(recipe: Recipe, rubric: Rubric): void;
function gradeSummary(rows: readonly CriterionResult[]): GradeSummary;
function gradingExitCode(grades: readonly GradeRecord[]): 0 | 1 | 2;
```

- [ ] Write contract tests for empty rubrics, multiline criteria, duplicate/unknown/missing assignments, path traversal, malformed results and summary/exit precedence. Use this concrete mixed outcome:

  ```ts
  const row: CriterionResult = {
    criterion_id: 'criterion-001', verdict: 'fail',
    observation: 'Required finding omitted', basis: 'The inspected delivery is complete',
    limitations: '', evidence: [{ kind: 'input', path: 'output/review.txt' }],
  };
  const unavailable: CriterionResult = {
    criterion_id: 'criterion-002', verdict: 'not_assessed',
    observation: '', basis: '', limitations: 'Checker timed out', evidence: [],
  };
  expect(gradeSummary([row, unavailable])).toBe('fail');
  expect(gradeSummary([])).toBe('indeterminate');
  ```

- [ ] Run `bun run test test/grading-contracts.test.ts test/grading-recipe.test.ts`; confirm the missing module/export failures.
- [ ] Implement strict zod schemas. IDs used as directory names must be safe single components; all digests are 64 lowercase hex characters; paths are normalized relative paths; deadlines/timeouts are positive finite safe numbers; scores are finite in `[0,1]`; metrics are finite numbers or booleans. Reject unknown schema versions. Require observations, basis and references on pass/fail; require an explanation on unclear/not-assessed.
- [ ] Port only Gauntlet's story-card parsing/serialization semantics into `rubric.ts`, with fixtures shared by cross-repository qualification. Preserve original raw bytes for full-rubric grading. For split grading, preserve frontmatter/description, select original-order criteria, serialize, reparse, and compare normalized text/order. Hash raw rubric bytes. Resolve explicit rubric and checker paths against the recipe directory. Validate exact assignment coverage before subprocesses.

  ```ts
  const assigned = recipe.checks.flatMap((check) => check.criteria);
  const expected = rubric.criteria.map((criterion) => criterion.criterion_id);
  if (new Set(assigned).size !== assigned.length ||
      assigned.length !== expected.length ||
      expected.some((id) => !assigned.includes(id))) {
    throw new Error('Recipe must assign every rubric criterion exactly once');
  }
  ```

  `gradingExitCode` returns 2 before considering semantic failures when any source is refused, any checker did not complete, or any criterion is unclear/not-assessed. Cost completeness is independent. An empty grade selection is an input error, not success.
- [ ] Add the fixture factory described above; run the two test files and `bun run typecheck`. Commit as `Define retained grading contracts and recipes`.

## Task 3: Snapshot retained evidence and allocate append-only grades

**Files:** Q: create `src/grading/files.ts`, `src/grading/store.ts`, `src/grading/input.ts`, `src/grading/legacy-input.ts`, `test/grading-input.test.ts`, `test/grading-store.test.ts`. Read existing `src/runner/manifest.ts`, `src/campaign/attempt-publish.ts`, `src/export-runs/manifest.ts`, `src/capture/output.ts` and `src/appliance/import.ts`; preserve their on-disk formats.

**Interfaces:**

```ts
function inventoryFiles(root: string): EvidenceFile[];
function assertInventory(root: string, files: readonly EvidenceFile[]): void;
function allocateGrade(gradesRoot: string, sourcePath: string): GradeAllocation;
function prepareRetainedInput(runPath: string, allocation: GradeAllocation): GradingInput;
function prepareConversationInput(runDir: string): GradingInput;
function freezeRequest(prepared: PreparedGrade): string; // request SHA-256
function publishGrade(allocation: GradeAllocation, grade: GradeRecord, markdown: string): void;
```

- [ ] Write tests using `createGradingFixture()` for two independent allocations, source bytes unchanged, interrupted request discovery, refusal records, same basenames from different directories, authenticated hash mismatch, and a legacy run with unknown subject completion.

  ```ts
  const f = createGradingFixture();
  try {
    const before = inventoryFiles(f.runDir);
    const first = allocateGrade(f.gradesRoot, f.runDir);
    const second = allocateGrade(f.gradesRoot, f.runDir);
    expect(first.gradeId).not.toBe(second.gradeId);
    const input = prepareRetainedInput(f.runDir, first);
    expect(input.source.mode).toBe('legacy');
    expect(input.completion).toBe('unknown');
    assertInventory(f.runDir, before);
    expect(input.files.some((file) => file.path === 'output/review.txt')).toBe(true);
  } finally { f.cleanup(); }
  ```

- [ ] Run `bun run test test/grading-input.test.ts test/grading-store.test.ts`; confirm failures before implementation.
- [ ] Implement regular-file copying/inventories with sorted POSIX-relative paths, size/hash verification and no followed symlinks. Hash only canonical relative inventory/content metadata for evidence identity; exclude grade IDs, snapshot locations and import timestamps. Allocate UUID directories exclusively. Create an initial `request.json` before preparation so refused inputs have history, then atomically freeze the complete request before checker work. Never replace a terminal grade.

  ```text
  <grade-id>/request.json
  <grade-id>/input/evidence/index.json
  <grade-id>/input/evidence/<retained-files>
  <grade-id>/recipe.yaml
  <grade-id>/rubric.md
  <grade-id>/checks/<check-id>/input.json
  <grade-id>/checks/<check-id>/artifacts/
  <grade-id>/grade.json
  <grade-id>/grade.md
  ```

  `publishGrade` writes the caller-supplied Markdown, then uses an exclusive terminal publication primitive for JSON after checker artifacts settle. Task 6 supplies `renderGrade` output; store tests supply fixture Markdown. Use existing durable file primitives without importing campaign execution state. Initial run grading references the private run's existing `evidence/` root; subsequent regrades copy inputs outside that run.
- [ ] Implement both adapters. Conversation: use its exact indexed evidence and retained rubric, preserving `conversation.json`/checks/native/trajectory/output. Legacy: import recorded checks and identity from the verdict, trajectory, allowlisted raw sessions and self-contained workdir output/Git files; exclude Gauntlet reports, full homes and dependency trees. A final run/attempt record proves execution ended, not task completion. Validate source attempt or export manifest hashes when present; reject a broken authenticated inventory instead of downgrading it to unauthenticated. Exported input means the existing per-run payload path, with bundle provenance when available. Record absent coverage in an indexed `availability.json` so every checker, including Gauntlet, can inspect it.
- [ ] Test exported legacy fixtures from `test/export-runs.test.ts`, refusal of active sources and external Git links, and that old verdict/check scripts are never executed. Run the two new files plus `test/export-runs.test.ts`, `test/runner-manifest.test.ts`, and typecheck. Commit as `Retain grading inputs and immutable invocation records`.

## Task 4: Execute ordinary checkers with owned deadlines and references

**Files:** Q: create `src/grading/process.ts`, `src/grading/executable.ts`, `src/grading/validate.ts`, `src/grading/credentials.ts`, `test/grading-executable.test.ts`, `test/grading-credentials.test.ts`. Use the existing credential registry and resolver; do not route through Coding-Agent provisioning.

**Interfaces:**

```ts
type CheckContext = {
  input: CheckerInput;
  checkDir: string;
  env: Readonly<Record<string, string>>;
  signal: AbortSignal;
};
type OwnedProcessResult = {
  code: number | null; signal: string | null;
  stop: 'timed_out' | 'cancelled' | null;
  cleanup_complete: boolean;
};
function runOwnedProcess(args: {
  executable: string; argv: string[]; cwd: string;
  env: Readonly<Record<string, string>>;
  stdoutPath: string; stderrPath: string;
  deadlineAtMs: number; signal: AbortSignal;
}): Promise<OwnedProcessResult>;
function validateCheckerResult(args: {
  value: unknown; input: CheckerInput; artifactRoot: string;
  artifacts: EvidenceFile[];
}): CheckerResult;
function runExecutableCheck(executable: string, context: CheckContext): Promise<CheckerExecution>;
function projectCheckerCredential(args: {
  credential: Credential | null; checker: 'gauntlet-assess' | 'executable';
  sourceEnv: Readonly<Record<string, string | undefined>>;
}): { env: Record<string, string>; connection: CheckerInput['connection'] };
```

`Credential` is the existing credential contract. Export `CheckContext` from `executable.ts` and `OwnedProcessResult` from `process.ts` for the later adapters.

- [ ] Add real executable fixtures for pass, semantic fail with exit 0, nonzero exit, malformed JSON, wrong invocation ID, invalid reference, generated measurement references, timeout, cancellation and a launcher that leaves a child holding stdout. Build fixtures from this real protocol example:

  ```js
  #!/usr/bin/env bun
  import { readFileSync, writeFileSync } from 'node:fs';
  const input = JSON.parse(readFileSync(process.env.QUORUM_CHECK_INPUT, 'utf8'));
  writeFileSync('test-output.txt', 'A required finding was omitted');
  process.stdout.write(JSON.stringify({
    schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id,
    criteria: input.criteria.map((criterion) => ({
      criterion_id: criterion.criterion_id, verdict: 'fail',
      observation: 'A required finding was omitted', basis: 'Compared against retained delivery',
      limitations: '', evidence: [
        { kind: 'input', path: 'output/review.txt' },
        { kind: 'artifact', path: 'test-output.txt', quote: 'A required finding was omitted' },
      ],
    })),
  }));
  ```

- [ ] Run `bun run test test/grading-executable.test.ts test/grading-credentials.test.ts`; verify missing implementations fail.
- [ ] Implement owned process execution using argument arrays, closed stdin, no terminal and file-backed stdout/stderr. On POSIX create a process group; terminate the group with TERM, then KILL after a bounded grace period within the declared allowance. Deadline/abort settlement must not depend solely on a pipe's `close` event. On unsupported process-tree platforms, fail preflight instead of launching an unmanaged checker. Verify group cleanup after leader exit. Retain diagnostics on every outcome; accept output only for exit 0, no stop cause and confirmed cleanup.
- [ ] Write read-only input JSON outside `artifacts/`, run in that private directory, verify executable identity, inventory settled artifacts and validate exact result ID/criterion coverage. Resolve input/artifact references against separate roots, verify quoted bytes and reject non-regular/escaped paths. Verify input hashes after each checker; mutation stops this snapshot. Keep malformed stdout as evidence of an instrument failure, with no accepted criterion judgments.
- [ ] Project credentials without inheriting the host environment. Credential-free checks get no auth. The Gauntlet adapter supports the existing Anthropic API-key and Mantle bearer routes. Custom executables support registry API-key credentials with an explicit `api_key_env`, plus Mantle bearer credentials: deliver the selected secret under `QUORUM_CHECK_API_KEY` and model/API/endpoint in the input's connection object. Use existing Mantle endpoint resolution. Unsupported routes, OAuth login flows and unresolved key-pool selection fail preflight. Keep required PATH/runtime/TLS settings explicit. Read environment only through `src/env.ts` in repository runtime code. Test two credentials with distinct fixture secrets and assert each checker sees only its selected one. Unknown provider usage stays unknown.
- [ ] Run the two new test files and typecheck. Commit as `Run executable graders with bounded process ownership`.

## Task 5: Adapt Gauntlet and reuse assessment accounting

**Files:** Q: create `src/grading/gauntlet.ts`, `src/grading/gauntlet-accounting.ts`, `test/grading-gauntlet.test.ts`; modify `src/runner/gauntlet-role.ts`, `src/runner/conversation.ts`; test existing `test/runner-gauntlet-role.test.ts`, `test/runner-conversation.test.ts`, `test/assessment-completion.test.ts`, `test/assessment-accounting.test.ts`.

**Interfaces:** Consume `CheckContext`, rubric helpers and existing `readAssessmentCompletion`/`reconcileAssessmentAccounting`/`estimateUsageSidecar`. Produce:

```ts
type RoleRecordStore = {
  read(): GauntletRoleRecord;
  write(record: GauntletRoleRecord): void;
};
type AssessmentAccountingResult = {
  usage: CheckerUsage;
  reconciliation: ReturnType<typeof reconcileAssessmentAccounting> | null;
  knownUsagePath: string | null;
  error: string | null;
};
type GauntletCheckExecution = CheckerExecution & {
  gauntlet: GauntletLayer | null;
  role: GauntletRoleRecord;
  accounting: AssessmentAccountingResult;
};
function requireAssessmentContract(binary: string, env: Readonly<Record<string, string>>): Promise<void>;
function readAssessmentAccounting(outDir: string, started: boolean, scratchDir: string): Promise<AssessmentAccountingResult>;
function runGauntletCheck(args: {
  binary: string; rubric: Rubric; context: CheckContext;
  roleStore?: RoleRecordStore;
  outputDir?: string;
}): Promise<GauntletCheckExecution>;
```

`GauntletLayer` is the existing verdict contract. Add optional `recordStore: RoleRecordStore` to `RoleProcessArgs`; omitted means the current `gauntlet-roles.json` behavior. Keep the existing public role functions and active-child cancellation behavior.

- [ ] Add a fake CLI fixture that reports the Task 1 contract, writes a valid structured `result.json`/completion digest and supports semantic fail, malformed report, timeout and incomplete usage modes. Assert that a semantic exit 1 with valid completion returns accepted failing criteria rather than an execution error. Assert that an old contract causes no assessment launch.

  ```ts
  expect(execution.status).toBe('completed');
  expect(execution.result?.criteria[0]).toMatchObject({
    criterion_id: 'criterion-001', verdict: 'fail',
    observation: 'Required finding omitted',
    evidence: [{ kind: 'input', path: 'output/review.txt' }],
  });
  expect(execution.gauntlet?.status).toBe('fail');
  ```

  In this assertion, `execution` is the awaited `runGauntletCheck` result against that fixture, using a one-criterion rubric parsed by Task 2. Add two successive assessments to prove distinct lifecycle records and IDs.
- [ ] Run `bun run test test/grading-gauntlet.test.ts test/runner-gauntlet-role.test.ts`; confirm new behavior fails before implementation.
- [ ] Add the injected record store to `invokeGauntletRole`, so both callers use its existing deadline/completion logic. A regrade initializes only its own role record in its check directory. The normal runner can keep its original record location/output directory. Bound the offline contract probe to five seconds, with closed stdin and no provider credentials; reject wrong version, malformed output, nonzero exit or timeout. Validate Gauntlet check allowances as greater than five seconds, preserving its existing five-second finalization reserve; custom executables retain the ordinary positive-timeout rule.
- [ ] Implement the adapter: render/reparse the assigned rubric; allocate an exact Gauntlet run ID with matching card ID; write its `{files: string[]}` evidence index; invoke `assess`; authenticate completion, result digest and process outcome; read structured fields before `GauntletLayerSchema` parsing. Map references to `kind: input` and verify row count, text and original-order criterion IDs. Preserve raw producer files for all outcomes. Do not parse the flattened evidence string.

  ```ts
  const criteria = raw.criteria.map((row, index) => ({
    criterion_id: assigned[index].criterion_id,
    verdict: row.verdict,
    observation: row.observation,
    basis: row.basis,
    limitations: row.limitations,
    evidence: row.references.map((path) => ({ kind: 'input' as const, path })),
  }));
  ```

  `raw` must already satisfy a strict assessment-specific zod schema; `assigned` is the reparsed selected criterion table. The compatibility layer can remain permissive for historical QA rows.
- [ ] Extract the existing three-journal reconciliation and filtered obol pricing from `runPreparedConversation` into `readAssessmentAccounting`. Retain physical-attempt coverage and known usage even on failure. Return reconciliation eligibility separately from pricing completeness. Missing price data does not discard accepted judgments; the normal runner will preserve its current eligibility gate in Task 7. Do not add usage twice when the same assessment appears in a grade and its legacy economics view.
- [ ] Run the new adapter test file, all four named existing test files and typecheck. Commit as `Adapt Gauntlet assessment to retained grading`.

## Task 6: Publish grades through the service and ordinary CLI

**Files:** Q: create `src/grading/service.ts`, `src/grading/history.ts`, `src/cli/grade.ts`, `src/cli/render-grade.ts`, `test/grading-service.test.ts`, `test/grading-history.test.ts`, `test/cli-grade.test.ts`; modify `src/cli/index.ts`; test existing `test/cli-show.test.ts`, `test/cli-show-batch.test.ts`.

**Interfaces:**

```ts
type GradeRuntime = {
  gauntletBin: string;
  envForCheck(check: RecipeCheck): Record<string, string>;
  connectionForCheck(check: RecipeCheck): CheckerInput['connection'];
  signal: AbortSignal;
  initialGauntlet?: { roleStore: RoleRecordStore; outputDir: string };
};
type GradingOutcome = { grade: GradeRecord; gauntlet: GauntletCheckExecution | null };
function runPreparedGrade(prepared: PreparedGrade, runtime: GradeRuntime): Promise<GradingOutcome>;
function gradeRetainedRuns(args: {
  runPaths: string[]; recipePath: string; gradesRoot: string;
  credentialsPath: string; gauntletBin: string; signal: AbortSignal;
}): Promise<GradeRecord[]>;
type GradeHistoryEntry = {
  gradeDir: string; request: Record<string, Json>;
  grade: GradeRecord | null; state: 'terminal' | 'incomplete';
};
function listGradeHistory(runPath: string, gradesRoot: string): GradeHistoryEntry[];
function renderGrade(gradeDir: string, grade: GradeRecord): string;
function renderGradeHistory(entries: readonly GradeHistoryEntry[]): string;
```

Import `RoleRecordStore`/`GauntletCheckExecution` from Task 5; keep them runtime-only. `initialGauntlet` is an internal compatibility hook, not a new user-selectable live recipe option. Populate `GradingOutcome.gauntlet` only for that single-check initial default; retained/split results live in `grade.checks`, without selecting one checker's run ID as the whole grade's identity.

- [ ] Write a real-process service test that grades the same retained fixture twice with different executable behavior. Read both terminal records and assert unchanged source hashes, differing grade IDs, one row per original criterion, preserved artifact references and no setup/subject process launches. Add a split recipe with one failing check and one timeout: retain the supported fail, synthesize the other row as not-assessed, and require CLI exit 2.
- [ ] Run `bun run test test/grading-service.test.ts test/grading-history.test.ts test/cli-grade.test.ts`; confirm the new modules/commands fail.
- [ ] Implement request preparation for all explicit selected paths before provider work. Resolve targets literally, allocate one grade per selected source, freeze non-secret recipe/implementation bytes and credentials' connection metadata, validate assignments, and run required contract probes. A bad source gets a refused terminal record; valid independent sources continue. A globally invalid recipe is a diagnostic for each selected source and makes no provider calls. Snapshot identity changes must never overwrite old grades.
- [ ] Implement sequential checks with finite deadlines. Convert ordinary process/protocol failures into unassessed rows for that check; continue unrelated checks. Cancellation, failed cleanup, evidence mutation, or typed authentication/billing/ownership stop conditions prevent later launches and retain not-started dispositions. Ordinary custom checker exits do not invent a provider-specific global stop cause. No automatic whole-grade retry.

  ```ts
  const missingRows = assigned.map((criterion) => ({
    criterion_id: criterion.criterion_id,
    verdict: 'not_assessed' as const,
    observation: '', basis: '',
    limitations: execution.error ?? execution.status,
    evidence: [],
  }));
  const rows = execution.result?.criteria ?? missingRows;
  ```

  Here `assigned` is the current check's original-order criteria and `execution` is its accepted/failed `CheckerExecution`. Assemble terminal results in rubric order, compute coverage and summary, and atomically publish. If cleanup cannot be established, publish an error outside the checker's writable directory and mark its artifacts unaccepted; never wait indefinitely for its output.
- [ ] Add `quorum grade <run-path...> --grader <recipe-path> [--grades-root <path>]`, `quorum grades <run-path> [--grades-root <path>] [--json]`, and exact grade-path handling in `quorum show`. Use `grades/` relative to the current directory as the local default grading root; the appliance always passes its configured absolute root. Use existing `credentials.yaml` resolution. Register SIGINT/SIGTERM once at the CLI boundary with an `AbortController`; restore handlers after completion. Render source/rubric/recipe identities, every criterion and its evidence, checker disposition and known/unknown costs.
- [ ] Scan each selected run's initial `grading/` and the configured regrade root. Include allocated requests lacking `grade.json` as incomplete; do not hide them behind an older pass. Match by recorded source identity and evidence digest, with original path as a locator; same basename alone never matches. Align criterion changes only for identical rubric digests. Show all known grading spend once per grade ID, separately from original execution costs. Intercept only explicit grade paths before the existing `show` resolver so old latest/prefix/batch display behavior remains covered.
- [ ] Run the three new test files, existing show tests and typecheck. Commit as `Expose retained grading and immutable history`.

## Task 7: Route the normal conversation assessor through the service

**Files:** Q: modify `src/runner/conversation.ts`; test `test/runner-conversation.test.ts`, `test/runner-conversation-gauntlet-integration.test.ts`, `test/assessment-accounting.test.ts`, `test/conversation-pricing.test.ts`, `test/composer.test.ts`, `test/composer-manifest.test.ts`.

**Interfaces:** Consume `prepareConversationInput`, `runPreparedGrade`, `GradeRuntime.initialGauntlet` and `readAssessmentAccounting`. Preserve `runPreparedConversation(a: PreparedConversation): Promise<FinalVerdict>` and its public argument shape.

- [ ] Extend existing conversation fixtures to assert an initial grade is retained, the default rubric/prompt/model/time allowance are unchanged, original Gauntlet role output paths remain present, and the existing verdict still comes from the current composer. Assert `gauntlet-roles.json` still contains exactly conversation and assessment. Add a source/pricing failure case to ensure initial grade evidence is retained without weakening the old verdict gate.

  ```ts
  expect(roles.assessment.out_dir).toBe(originalAssessmentOutDir);
  expect(initialGrade.criteria).toHaveLength(expectedCriterionCount);
  expect(verdict.final).toBe(expectedExistingFinal);
  expect(initialGrade.checks[0].accounting_source).toBe('gauntlet-journal');
  ```

  Extend each existing fixture's expected values; derive `initialGrade` by reading the only initial grade directory created by that run, not by invoking an extra assessor.
- [ ] Run `bun run test test/runner-conversation.test.ts test/conversation-pricing.test.ts`; confirm the missing initial grade/shared call fails.
- [ ] After capture/post-checks and their current admission gates, construct a one-check default recipe assigning the original full rubric, current grader model/environment, and 120-second allowance. Allocate under `<run>/grading/`, use the private captured evidence, and call `runPreparedGrade` with the existing assessment output directory and role store. Replace the hardcoded assessment invocation/mapping block; keep conversation execution/capture/post-check order intact.
- [ ] Feed the adapter's compatibility Gauntlet result into `compose` with the original checks/capture/error/manifest gates. Use the shared accounting result for the existing reconciliation eligibility handling and filtered obol projection. Preserve the driver's economics and original default final-status precedence. Early runs that never reach assessment keep the current failure behavior and do not manufacture a completed initial grade.
- [ ] Run all named portable test files, then the actual CLI integration fixture with `GAUNTLET_ROOT` pointing at Task 1's implementation checkout: `bun run test test/runner-conversation-gauntlet-integration.test.ts`. It uses loopback providers, not paid calls. Commit as `Share default conversation grading with retained runs`.

## Task 8: Add appliance grading scope and read-only retained mounts

**Files:** Q: create `src/appliance/grading-credentials.ts`, `test/appliance-grading-credentials.test.ts`; modify `src/appliance/types.ts`, `src/credentials/scope.ts`, `src/appliance/credential-scope.ts`, `src/appliance/container.ts`, `src/appliance/provenance.ts`, `scripts/evals-container`; test existing `test/appliance-container.test.ts`, `test/appliance-credential-scope.test.ts`, `test/appliance-provenance.test.ts`, `test/evals-container.test.ts`, `test/credential-scope.test.ts`.

**Interfaces:** Add a closed grading scope alongside existing empty/live scopes; do not weaken the existing live scope or synthesize an agent. Persist the same scope in the job and provenance. Define in `types.ts`:

```ts
type GradingCredentialScope = {
  schemaVersion: 1;
  kind: 'grading';
  agent: null;
  oauth: null;
  checks: {
    check_id: string;
    credential: string | null;
    api_key_env: string | null; // approved source name, never a value
    api: string | null;
    model: string | null;
    endpoint: string | null;
  }[];
};
type GradingMounts = {
  inputHostRoot: string;
  inputContainerRoot: string;
  gradesHostRoot: string;
  gradesContainerRoot: string;
};
type GradingCredentialMaterial = {
  scope: GradingCredentialScope;
  privateRoot: string;
  checkerEnvFiles: Record<string, string>;
};
function stageGradingCredentials(args: {
  loaded: LoadedApplianceStateConfig;
  scope: GradingCredentialScope;
  bundleEnv: Readonly<Record<string, string | undefined>>;
  stageRoot: string;
}): GradingCredentialMaterial;
```

`LoadedApplianceStateConfig` already exists. Load/validate the blessed credential bundle only when the frozen scope requests material. The file transport carries private selected keys to the grading supervisor, which launches each checker with only its own projection; files are outside retained inputs and published grades. Write per-check JSON environment maps under `privateRoot`, mount that directory read-only at `/run/quorum/grading-credentials`, and pass its path only to the parent through `QUORUM_GRADING_CREDENTIALS_DIR`. The grading service loads only the IDs bound by the frozen scope, and does not forward that directory variable to checkers. Zero-material jobs omit the directory entirely.

- [ ] Add projection and container-command tests for: two checkers using different keys; a credential-free recipe with a missing bundle; no subject env/OAuth mounts; retained inputs read-only; grading output writable and disjoint; cancellation/status after credential removal; and a replacement container ID refusing execution.

  ```ts
  expect(scope.agent).toBeNull();
  expect(scope.oauth).toBeNull();
  expect(scope.checks.map((check) => check.credential)).toEqual(['judge_a', 'judge_b']);
  expect(firstCheckerEnv.QUORUM_CHECK_API_KEY).toBe('fixture-a');
  expect(secondCheckerEnv.QUORUM_CHECK_API_KEY).toBe('fixture-b');
  expect(Object.values(firstCheckerEnv)).not.toContain('fixture-b');
  expect(Object.values(secondCheckerEnv)).not.toContain('fixture-a');
  expect(firstCheckerEnv).not.toHaveProperty('SUBJECT_API_KEY');
  expect(firstCheckerEnv).not.toHaveProperty('JUDGE_B_KEY');
  expect(secondCheckerEnv).not.toHaveProperty('JUDGE_A_KEY');
  ```

  Construct the environments through the real projection with fixture keys; also inspect actual generated argument arrays/mount signatures rather than asserting only these object fields.
- [ ] Run `bun run test test/appliance-grading-credentials.test.ts test/appliance-container.test.ts`; confirm the grading scope/mount mode is unsupported before implementation.
- [ ] Implement the grading scope with strict schema validation and public source names only. Reuse no-follow bundle reads/private-file writers from `credential-scope.ts`. Build a selected key file per checker and deny subject/OAuth material; unknown selections fail before credentials or container launch. Credential-free scope remains an explicit grading job with zero secret files. Extend material/scope binding and mount signatures for this new variant without accepting a legacy null scope as execution authority.
- [ ] Extend the existing container wrapper with paired `--grading-input <absolute-dir>` and `--grading-output <absolute-dir>` options for `up`: mount the selected retained input root read-only at `/run/quorum/grading-input`, grading output writable at `/run/quorum/grading-output`, code read-only, and no default auth. Accept neither flag alone. Add optional `--grading-credentials <absolute-dir>` only in this mode for the private read-only mount described above. Verify observed mounts against those exact roots and capture the immutable container ID. The underlying results mount must also be read-only in this mode; a read-only alias over a still-writable source mount is insufficient. Prevent writable output/private credential roots from overlapping the retained source. Reuse the current fixed-ID exec/cancellation mechanism.
- [ ] Add grading provenance with the exact recipe/source/checker identities, actual container mounts and nullable credential-bundle identity for zero-material jobs. Keep existing live provenance's required bundle unchanged by using a separate grading variant. Run all named tests and typecheck. Commit as `Add isolated appliance grading credentials and mounts`.

## Task 9: Expose grading as a helper-owned appliance job

**Files:** Q: create `src/appliance/grading.ts`, `test/appliance-grading.test.ts`; modify `src/appliance/cli.ts`, `src/appliance/jobs.ts`, `src/appliance/types.ts`, `src/appliance/config.ts`, `src/appliance/process.ts`, `src/appliance/preflight.ts`, `src/appliance/summary.ts`; test existing `test/appliance-cli.test.ts`, `test/appliance-jobs.test.ts`, `test/appliance-config.test.ts`, `test/appliance-process.test.ts`, `test/appliance-preflight.test.ts`, `test/appliance-locks.test.ts`.

**Interfaces:** Add job kind `grade` and a discriminated `CreateJobRequest` variant with null Coding-Agent selection, required grading scope and a frozen grading request. Add optional appliance `grading_root`, defaulting to `<appliance root>/grades`, validated as disjoint from source results and credential state. Expose:

```ts
type ApplianceGradeRequest = {
  run_paths: string[];
  recipe_path: string;
  recipe_sha256: string;
  evals_sha: string;
  gauntlet_sha: string;
  grades_root: string;
  scope: GradingCredentialScope;
};
function submitGradingJob(args: {
  loaded: LoadedApplianceStateConfig;
  request: ApplianceGradeRequest;
  requester: { agent: string | null; thread?: string; task?: string };
}): Promise<JobRecord>;
function runGradingJob(loaded: LoadedApplianceStateConfig, jobId: string): Promise<void>;
```

`JobRecord` is the existing appliance type extended for the new kind. Public job artifacts record grade directory references separately from `run_id`/`batch_id`; they do not claim a new subject attempt.

- [ ] Add action/worker tests for the actual `evals-appliance grade <run-path...> --grader <recipe-path>` command. Require an initial immutable job record before launch, exact recipe/run selection, distinct checker credentials, refusal on changed pinned inputs, ordinary result code propagation, detached status/history, cancellation and continued readable results when the bundle later disappears.
- [ ] Run `bun run test test/appliance-grading.test.ts test/appliance-cli.test.ts test/appliance-jobs.test.ts`; confirm missing command/job variant failures.
- [ ] Add a grading-specific dispatch branch in `dispatchDetachedWorker`, reusing existing jobs, logs, run/sync/live-spend locks and verified-container lifecycle. Keep shared lifecycle primitives shared; do not route grading through `buildLiveCredentialRequest` or campaign controller admission. Reuse repo synchronization/ref verification but freeze the recipe/checker bytes against the exact executable checkout before admission, so a sync cannot change what a submitted recipe means. Scope sources and output roots belong to the frozen job, not ambient mutable arguments.
- [ ] Preflight checks terminal source inventory, explicit/retained rubric, exact assignments, configured output root, installed checker/dependencies and Task 1's Gauntlet probe only when that adapter is selected. A deterministic recipe skips assessor/provider setup and needs no credential bundle. Reconcile the Task 8 container and invoke the same `quorum grade` service with the configured absolute grading root. Private credential transport is not recorded in argv/provenance or grade artifacts. Appliance recipes and custom executables must be available under the pinned evals checkout; the local command retains ordinary explicit-path support.

  ```ts
  const argv = [
    'quorum', 'grade', ...containerRunPaths,
    '--grader', containerRecipePath,
    '--grades-root', containerGradesRoot,
  ];
  ```

  `containerRunPaths` and `containerRecipePath` are the frozen host selections translated through the verified mounts; `containerGradesRoot` is `/run/quorum/grading-output`, backed by the configured `request.grades_root`. Test translations where host and container roots differ.
- [ ] Persist progress/terminal grade references, preserving per-input refusal and cancellation records. A semantically failing complete grade is a completed grading job with exit 1; an incomplete/refused grade surfaces exit 2. The helper reports these outcomes distinctly from launch/ownership failure. Extend existing status/show/costs readers and identity-verified cancellation for `grade`; never reopen a campaign or rewrite its behavioral headline. No resume or retry loop is added.
- [ ] Run the new test and all named existing appliance tests, plus typecheck. Commit as `Expose unattended appliance grading jobs`.

## Task 10: Qualify the complete iteration loop and document operation

**Files:** Q: create `test/grading-gauntlet-integration.test.ts`, `test/appliance-grading-integration.test.ts`, `docs/grading.md`; modify `README.md`, `docs/appliance-runbook.md`, `AGENTS.md`. Reuse `test/assessment-wire-fixture.ts`, the existing real Gauntlet loopback fixture patterns and appliance test dependency injection. G: run required repository checks with Task 1's change.

**Interfaces:** Use only the ordinary commands and persisted versioned records above. This task adds qualification/documentation, not an alternate operator runtime under `docs/`.

- [ ] Add a three-source integration matrix: conversation retained evidence, direct legacy run, exported legacy payload. Grade each with the updated Gauntlet adapter and a split recipe with a custom executable. Use the actual Gauntlet CLI and loopback scripted reads/reports. Assert original hashes unchanged, two distinct immutable grade IDs, original criterion coverage, preserved structured fields and citations, and zero subject launches.

  ```ts
  expect(subjectLaunches).toBe(0);
  expect(first.grade_id).not.toBe(second.grade_id);
  expect(first.criteria.map((row) => row.criterion_id)).toEqual(expectedIds);
  expect(second.criteria.map((row) => row.criterion_id)).toEqual(expectedIds);
  assertInventory(sourceRunDir, originalFiles);
  ```

  `subjectLaunches` is an instrumented process-launch counter at the test boundary, not a guess from an absent file. The source fixture includes a setup/launcher sentinel that would fail if invoked. Add one loopback report-repair case and one timeout with unknown usage. Compare generated subset parsing with Gauntlet's real parser on multiline criteria and shared rubric context.
- [ ] Add the helper integration path with a deterministic checker and a credentialed loopback checker. Exercise actual CLI dispatch, job persistence, mount/credential projection, status and cancellation. Where a test environment lacks Docker, keep the portable process-boundary fixture but do not claim it proves real mounts. Before declaring appliance integration qualified, perform the deterministic no-provider demonstration through the installed helper on a configured appliance, recording job/grade pointers and outcomes in the existing experiment-log convention.
- [ ] Write `docs/grading.md` with an executable example using the Task 4 protocol, a whole-rubric and split recipe for a concrete retained rubric, history/show examples, custom usage reporting, exit 0/1/2 semantics, missing legacy evidence and recipe provenance limitations. Document dependencies installed before launch and the supported credential projections. Update the runbook with the helper grade command, configured grading root, read-only evidence, status/cancel/readout, and no campaign headline replacement. Update CLI commands/architecture in `AGENTS.md` and the README.
- [ ] Run the new integration tests with `GAUNTLET_ROOT` explicitly set to Task 1's checkout, then the required full checks:

  ```text
  Q: bun run check
  Q: bun run quorum check
  G: bun run check
  ```

  Keep full-check runs sequential. They include the repositories' existing required suites; investigate failures rather than replacing checks with smaller selections. Record actual counts/outcomes and the exact tested Gauntlet revision in the implementation handoff.
- [ ] Commit as `Qualify retained grading and appliance operation`. Do not claim improved semantic grading accuracy from scripted transport tests. Paid semantic comparison of the retained full-review misses remains a later grading experiment.

## Spec coverage and completion gate

| Spec requirement | Tasks / required evidence |
| --- | --- |
| Regrade without execution | 3, 6, 10; subject count stays zero and original hashes match |
| Swap/split assessment | 2, 4, 5, 6; real executable contract and exact criterion coverage |
| Criterion judgment/evidence/history | 1, 2, 3, 5, 6; structured producer fields and immutable invocation readout |
| Legacy and exported payloads | 3, 10; retained sources, missingness and manifest verification |
| Unattended failures | 4, 6, 9, 10; timeouts, process descendants, cancellation and exit precedence |
| Default runner compatibility | 5, 7; existing lifecycle, composition, artifact paths and cost coverage |
| Appliance operation | 8, 9, 10; credential-free and credentialed paths, actual helper demonstration |
| Original campaign immutability | 3, 6, 9, 10; separate grade root, unchanged manifests/reports |

The first six tasks provide the retained-run iteration loop. The feature is complete only after default-runner compatibility, appliance operation and the full acceptance checks also pass. No dashboard, campaign policy, voting layer or checker packaging work is required to reach that gate.
