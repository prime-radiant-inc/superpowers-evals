# Task 3 implementation report

## Implementation

- Added `src/grading/files.ts` for no-follow regular-file reads and copies,
  sorted POSIX-relative inventories, size/SHA-256 verification, canonical
  evidence digests, availability validation, and derived-index validation.
  `inventoryFiles` and `assertInventory` remain exhaustive and include
  `index.json`; `inventoryLogicalEvidence` and `assertLogicalEvidence` provide
  the Task 4-facing logical view that excludes only the derived index.
- Added `src/grading/store.ts` for exclusive UUID allocations, durable
  discoverable allocation placeholders, one-way frozen requests containing
  source/evidence/rubric/recipe/implementation/connection metadata, and
  exclusive terminal Markdown/JSON publication. Request and artifact reads
  reject symlinks and terminal records are never replaced.
- Added `src/grading/input.ts` for indexed conversation evidence and retained
  rubric preparation. Initial private conversation evidence may receive the
  derived `availability.json` and updated index before sealing. Terminal source
  evidence is left unchanged; a regrade snapshot derives its own availability
  and index.
- Added `src/grading/legacy-input.ts` for terminal direct and exported legacy
  runs. It authenticates available attempt/BundleManifest inventories and
  identity, rejects broken authentication and external Git pointers, copies
  only trajectory, allowlisted raw sessions, and regular self-contained
  workdir output, and omits Gauntlet reports, verdict/check history, homes,
  credential-shaped files, and dependency trees. Missing/omitted coverage is
  recorded in the indexed availability file; absent subject completion is
  represented as `unknown`.
- Added focused tests for allocation/history, immutable freeze/publication,
  refusals, source byte preservation, logical inventory/index behavior,
  no-follow and same-basename cases, conversation evidence, terminal
  conversation snapshots, authenticated attempt/export inputs, active sources,
  external Git links, credential omission, and real `exportRuns` payloads.

## TDD evidence

RED (before the four production modules existed):

`bun run test test/grading-input.test.ts test/grading-store.test.ts`

Exited 1 with 0 passing tests, 2 failing tests, and 2 module-load errors for
the missing `src/grading/files.ts` and `src/grading/store.ts` modules.

GREEN:

`bun run test test/grading-input.test.ts test/grading-store.test.ts`

Passed 13 tests, 0 failed, and 57 assertions.

Named Task 3 suite:

`bun run test test/grading-input.test.ts test/grading-store.test.ts test/export-runs.test.ts test/runner-manifest.test.ts`

Passed 38 tests, 0 failed, and 166 assertions.

`bun run typecheck`

Exited 0 (`tsc --noEmit`).

`bunx biome check src/grading/files.ts src/grading/store.ts src/grading/input.ts src/grading/legacy-input.ts test/grading-input.test.ts test/grading-store.test.ts`

Exited 0 with all six files clean.

`git diff --check`

Exited 0 with no whitespace errors.

## Changed files

- `src/grading/files.ts`
- `src/grading/store.ts`
- `src/grading/input.ts`
- `src/grading/legacy-input.ts`
- `test/grading-input.test.ts`
- `test/grading-store.test.ts`
- `.superpowers/sdd/2026-09-14-extract-grader/task-3-report.md`

## Self-review

- Generic source integrity checks still inventory every regular file,
  including `index.json`; only the dedicated logical evidence validator omits
  the derived index. This is the helper Task 4 should call after checker
  mutation checks.
- Evidence identity hashes only sorted `{path,size,sha256}` metadata and is
  independent of grade IDs, snapshot locations, and import time. Availability
  content contains only version, completion, limitations, and path statuses;
  it has no IDs, timestamps, or host locations.
- Authenticated manifests are validated before any selected file is copied.
  A malformed or mismatched manifest is a hard refusal, never a fallback to
  unauthenticated import. Existing source bytes and terminal conversation
  indexes remain unchanged during regrade snapshots.
- The adapter never invokes setup, old `checks.sh`, a Coding-Agent, Gauntlet,
  or subject execution. It reads recorded verdict/check data and source
  artifacts only; request freezing and terminal publication are separate from
  campaign execution state.

## Concerns

`prepareConversationInput` is the initial private-run boundary. If a terminal
conversation source predates `availability.json`, it returns an in-memory
availability view while preserving that source; `prepareRetainedInput` is the
regrade boundary and writes the derived availability/index into the new
snapshot. Downstream callers should use the latter for terminal regrades.
