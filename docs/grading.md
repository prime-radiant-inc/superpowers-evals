# Grade retained runs

`quorum grade` assesses a terminal retained run without executing its scenario
again. Each invocation creates a new grade, preserving the selected evidence,
recipe, rubric, criterion judgments and checker artifacts. Use separate recipes
to compare assessment implementations or split criteria between checkers.

## Regrade and inspect history

```bash
bun run quorum grade results/<run> --grader ./graders/whole.yaml --grades-root ./grades
bun run quorum grade results/<run> --grader ./graders/split.yaml --grades-root ./grades
bun run quorum grades results/<run> --grades-root ./grades --json
bun run quorum show ./grades/<grade-id>
bun run quorum show ./grades/<grade-id>/grade.json --json
```

Pass multiple retained run paths to `grade` to apply the same recipe to each.
The grading root must be disjoint from every selected source: neither inside a
source nor an ancestor of it. An unsafe output location is refused before
allocation and can therefore leave no grade record.
Use real directory paths: retained-source reads refuse symbolic links in the
path, including ancestor aliases such as Darwin's `/var` (use `/private/var`).

Supported sources are terminal conversation runs, direct legacy QA runs, and
retained run payloads from `export-runs`. Setup, Coding-Agent execution and the
old `checks.sh` are not replayed. Recorded checks remain historical evidence.
Retained-source preparation and process ownership support Linux and Darwin
hosts. This host restriction does not exclude evidence from Windows subjects.

The original run and any campaign report retain their published verdicts.
Regrades are separate observations. A hard interruption can leave a request
without a terminal grade; `grades` exposes that incomplete history rather than
inventing a completed result. `show` accepts an explicit terminal grade directory
or `grade.json` path.

## A concrete rubric and recipes

Create `graders/rubric.md`:

```markdown
---
id: retained-review
title: Retained review example
---

Inspect the delivered review in output/review.txt.

## Acceptance Criteria
- The review includes the text "Known defect identified".
- The review names the affected file "src/example.ts".
```

Criteria receive IDs in rubric order: `criterion-001`, `criterion-002`, and so
on. Their identity includes the rubric digest. The same ordinal in a changed
rubric is a different obligation. Wrapped criterion lines and shared rubric
context are preserved.

For a credential-free whole-rubric check, create `graders/whole.yaml`:

```yaml
schema_version: 1
name: literal-review
rubric: ./rubric.md
checks:
  - id: literal-review
    checker: ./review-check.mjs
    criteria: [criterion-001, criterion-002]
    timeout_seconds: 30
    config: {}
```

The executable below implements this deliberately literal rubric. A split
recipe, `graders/split.yaml`, can assign the first criterion to Gauntlet and
the second to that executable:

```yaml
schema_version: 1
name: split-review
rubric: ./rubric.md
checks:
  - id: finding
    checker: gauntlet-assess
    criteria: [criterion-001]
    credential: sonnet5
    timeout_seconds: 120
    config: {}
  - id: filename
    checker: ./review-check.mjs
    criteria: [criterion-002]
    timeout_seconds: 30
    config: {}
```

Every criterion must be assigned exactly once. Checks run sequentially in recipe
order. Independent checks can continue after a checker error; cancellation,
evidence mutation, failed cleanup and global stop conditions stop the request.
There is no automatic whole-grade retry: run another explicit command to create
another grade.

Recipe paths resolve relative to the recipe file. Set `rubric: retained` to use
the conversation run's retained rubric. A legacy run without that rubric needs
an explicit file; the current scenario's story is never substituted silently.

The split example uses the repository's `sonnet5` registry entry. Supply the key
that entry names before launch, or select your own grader credential. Use
`--credentials-file <path>` for another registry and `--gauntlet-bin <path>`
for an explicit Gauntlet launcher. The built-in adapter requires the structured
assessment output contract and refuses an unsupported Gauntlet build before
provider work. To use Gauntlet for the whole rubric, assign both criterion IDs
to one `gauntlet-assess` check.

## Executable checker example

Save this as `graders/review-check.mjs`, then run
`chmod +x graders/review-check.mjs`. Install Bun and any checker dependencies
before submitting a grade.

```javascript
#!/usr/bin/env bun
import { join } from 'node:path';

const input = await Bun.file(process.env.QUORUM_CHECK_INPUT).json();
const path = 'output/review.txt';
const available = input.inventory.some((file) => file.path === path);
const text = available
  ? await Bun.file(join(input.evidence_root, path)).text()
  : null;
const literals = {
  'criterion-001': 'Known defect identified',
  'criterion-002': 'src/example.ts',
};
const observations = input.criteria.map(({ criterion_id }) => {
  const literal = literals[criterion_id];
  if (literal === undefined) throw new Error(`Unknown criterion: ${criterion_id}`);
  return { criterion_id, literal, found: text === null ? null : text.includes(literal) };
});
await Bun.write('observations.json', JSON.stringify(observations, null, 2));

const criteria = observations.map(({ criterion_id, literal, found }) => ({
  criterion_id,
  verdict: found === null ? 'not_assessed' : found ? 'pass' : 'fail',
  observation: found === null
    ? 'The delivered review is unavailable.'
    : `The retained review ${found ? 'contains' : 'does not contain'} ${JSON.stringify(literal)}.`,
  basis: 'This example measures the rubric’s exact text requirement.',
  limitations: 'Literal matching does not establish the correctness of a review.',
  evidence: [
    ...(available ? [{ kind: 'input', path }] : []),
    { kind: 'artifact', path: 'observations.json' },
  ],
}));
console.log(JSON.stringify({
  schema_version: 1,
  invocation_id: input.invocation_id,
  check_id: input.check_id,
  criteria,
  usage: { value: null, complete: false },
}));
```

quorum launches the executable with no positional arguments, closed stdin and no
terminal. `QUORUM_CHECK_INPUT` points to its read-only input JSON. That input
contains the assigned criteria, inventory, evidence root, rubric digest,
configuration, non-secret connection settings and absolute `deadline_at_ms`.
The current working directory is this check's private `artifacts/` directory.

Write exactly one result JSON object to stdout and diagnostics to stderr.
Exit zero means the protocol completed, including when criterion judgments are
`fail`. A nonzero process exit, invalid JSON, timeout or failed process cleanup
is a checker execution failure. The parent owns the deadline and process group.

Each assigned criterion needs one row with `criterion_id`, `verdict`,
`observation`, `basis`, `limitations` and `evidence`. Verdicts are `pass`, `fail`,
`unclear` or `not_assessed`. Passing and failing rows require an observation,
basis and evidence. Uncertainty or missing assessment needs an explanation.
References use `kind: input` or `kind: artifact` and an inventory-relative path;
an optional `quote` must occur exactly in the referenced text. References cannot
escape their root or cite a sibling checker's artifacts.

Optional `score` (0–1), numeric/boolean `metrics`, `tags`, `notes` and JSON
`details` stay attached to the check. They do not override criterion verdicts.

### Usage and credentials

Custom usage is optional and uses
`{ value: TokenUsage | null, complete: boolean }`. `TokenUsage` is the normalized
[economics contract](../src/contracts/economics.ts), including pricing facts;
it is not a raw provider response. Retain supporting usage measurements in the
checker artifacts. Custom accounting is labeled checker-reported. Missing usage,
including the example's explicit unknown value, is not a measured zero. Unknown
cost alone does not change a valid criterion verdict or the command exit code.

Retained recipes support these projections:

| Checker | Supported credential | Child receives |
| --- | --- | --- |
| Executable | None | No selected provider credential; `connection` is null |
| Executable | API-key entry with explicit `api_key_env`, or Mantle `bedrock-bearer` | Selected secret as `QUORUM_CHECK_API_KEY`; model/API/endpoint in input |
| `gauntlet-assess` | Anthropic API key, or Mantle `bedrock-bearer` | Adapter-specific Anthropic key/endpoint projection |

OAuth and key-pool checker routes are refused. Each checker receives only its
selected credential projection and required runtime environment. Custom checkers
are trusted programs; the local working directory is not a sandbox. A checker
that executes retained subject code must arrange disposable isolation without
provider credentials.

## Results and exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Every check completed and every criterion passed |
| 1 | Completed assessment includes a failing criterion, with no incomplete or uncertain result |
| 2 | Refusal, incomplete assessment, uncertainty, execution error or timeout |
| 130 | SIGINT cancellation, after checker settlement and terminal grade publication |
| 143 | SIGTERM cancellation, after checker settlement and terminal grade publication |

Exit 2 takes precedence over a semantic failure elsewhere in the request.
An unsuccessful check gets parent-generated `not_assessed` rows for its assigned
criteria. Previous invocations remain available.

Each grade directory retains `request.json`, `recipe.yaml`, `rubric.md`, its
`input/evidence/` snapshot, per-check inputs/logs/results/artifacts under
`checks/<check-id>/`, and terminal `grade.json`. `grade.md` is the rendered view.
The request freezes source and evidence identities, rubric and recipe bytes,
checker identities and non-secret connections. Criterion judgments retain their
observation, basis, limitations and citations.

Legacy inputs can have missing logs or completion facts. Availability and
provenance limitations remain in the snapshot; a missing delivered review is not
proof that the subject omitted a required finding. Prior judge reasoning is not
included as new assessment evidence. Unauthenticated legacy imports bind the
bytes observed at import, not a verified reconstruction of the original run.

Launcher hashes do not freeze transitive imports, external tools or a provider's
model. Install and record those dependencies separately. This interface makes
assessment experiments repeatable against retained evidence; it does not prove
that another grader is more accurate.

## Appliance operation

Use the installed helper for shared-appliance grading. It owns submission,
credentials, locks, container lifecycle and state-only readout. See
[retained grading in the appliance runbook](appliance-runbook.md#retained-grading).
The current [qualification record](experiments/2026-09-15-retained-grading-qualification.md)
records both portable process evidence and the native EROFS/cancellation pilot;
it also retains earlier image-build failures and the supervisor timing fix.
