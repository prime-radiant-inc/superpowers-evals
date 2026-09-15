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

## Fix round 1 (review base `a085b6b1d034c942ea3966c22a0fab63ac154f48`)

The independent review identified five important gaps. This round addressed
all five with focused regression tests:

- Conversation imports now authenticate the retained source before adapter
  dispatch. Attempt and export identities and file coverage are retained in
  conversation provenance; malformed manifests and changed indexed bytes are
  hard refusals.
- `prepareRetainedInput` validates a terminal verdict with a valid
  `finished_at` before reading either adapter. Active indexed conversations
  are refused without writing availability or replacing their source index.
  `prepareConversationInput` remains the initial private-run path and may add
  availability/update its derived index before terminal publication.
- Legacy selected trees are traversed from source-root-relative paths with
  no-follow directory validation, so `home` and intermediate agent-home
  symlinks cannot redirect raw-session imports. Subsequent reads retain the
  source root and validate every path component.
- Authenticated source identities are carried through every selected copy and
  parsed metadata read. `copyRegularFiles` compares copied size/hash metadata
  with the admitted inventory before writing, and both adapters use the same
  authenticated read helper.
- `allocateGrade` rejects canonical source/storage overlap before any
  mkdir/chmod/write, while `assertGradeAllocationDisjoint` rejects fabricated
  overlapping allocations at the retained-input boundary. The explicit
  `allocateInitialGrade(runDir)` shares the durable allocation internals and
  is the only private `<runDir>/grading/<UUID>` path permitted before a
  terminal verdict/attempt manifest.

### Fix-round TDD evidence

RED (new regression tests before the fix):

`bun run test test/grading-input.test.ts test/grading-store.test.ts`

Exited 1 with 8 existing tests passing, 7 new tests failing, 1 module-load
error for the missing `allocateInitialGrade` export, and 44 assertions. The
failures were the expected conversation authentication bypass, active
conversation mutation, ancestor-symlink import, unbound copy, and overlap
allocation behaviors.

GREEN:

`bun run test test/grading-input.test.ts test/grading-store.test.ts`

Passed 22 tests, 0 failed, and 80 assertions.

Named Task 3 suite:

`bun run test test/grading-input.test.ts test/grading-store.test.ts test/export-runs.test.ts test/runner-manifest.test.ts`

Passed 47 tests, 0 failed, and 189 assertions.

`bun run typecheck`

Exited 0 (`tsc --noEmit`).

`bunx biome check src/grading/files.ts src/grading/store.ts src/grading/input.ts src/grading/legacy-input.ts test/grading-input.test.ts test/grading-store.test.ts`

Exited 0 with all six files clean.

`git diff --check`

Exited 0 with no whitespace errors.

### Fix-round self-review

- `assertLogicalEvidence` remains the exported Task 4 validator: generic
  `inventoryFiles`/`assertInventory` stay exhaustive and include
  `index.json`; only the dedicated logical validator excludes the derived
  index. Snapshot preparation calls it after writing the derived index.
- Terminal regrades never call the initial mutation path. Task 7 must use
  `allocateInitialGrade` and `prepareConversationInput` before terminal
  publication, then retain the existing terminal verdict/economics behavior;
  `prepareRetainedInput` is reserved for validated terminal sources and
  writes only to the disjoint snapshot allocation.
- Missing or invalid source paths remain allocatable when the grading root is
  separate, allowing refusal records to be published. The overlap check is
  path-only and does not turn allocation into source eligibility validation.
- No unresolved issues were found in the focused diff. The original source
  trees, source indexes, verdicts, prior grades, and historical check scripts
  remain read-only during retained preparation.

## Fix round 2 (review base `c786d275d15efb06c4d3a7d457d5cf30b47ba8b1`)

The scoped rereview left I3 and I4 open and found N1 in the previous fix. This
round closes those findings without changing the retained source formats:

- Legacy selected-tree traversal and every retained-source read now use the
  existing descriptor-relative pinned directory primitives. The source root
  and each ancestor are opened without following links, so replacement of an
  intermediate directory between discovery and open cannot redirect a read.
  `readPinnedRegularFile` explicitly refuses unsupported platforms instead of
  reopening a path through the weaker pathname helper; Linux and Darwin are the
  supported pinned platforms.
- Conversation imports admit the complete `evidence/` inventory for both
  authenticated and unauthenticated sources. Each file is pinned-read and
  compared with its inventory identity before the index, conversation record,
  or checks are parsed. Snapshot copying always receives that admitted
  inventory, so a later source replacement is refused rather than copied into
  checker-visible evidence.
- Authenticated attempts keep strict manifest coverage for listed files while
  explicitly admitting only files below the curated direct raw-session roots
  when the attempt manifest intentionally excludes `home`. The copied bytes
  are hashed at admission, and the resulting provenance records the expanded
  coverage and source-relative uncovered paths; limitations state the same
  exception. Export manifests remain fully strict.

### Fix-round TDD evidence

RED (new regression tests before the fix):

`bun run test test/grading-input.test.ts test/grading-store.test.ts`

Exited 1 with 22 tests passing, 3 expected regression failures, and 83
assertions. The failures were the raw-session ancestor replacement race, the
unauthenticated conversation metadata/copy replacement, and the authenticated
attempt's intentionally uncovered home session.

GREEN (after the implementation):

`bun run test test/grading-input.test.ts test/grading-store.test.ts`

Passed 25 tests, 0 failed, and 89 assertions.

The focused home-session coverage regression was rerun after its assertions:

`bun run test test/grading-input.test.ts -t "authenticated attempts admit and bind intentionally uncovered home sessions"`

Passed 1 test, 0 failed, and 7 assertions.

Named Task 3 suite:

`bun run test test/grading-input.test.ts test/grading-store.test.ts test/export-runs.test.ts test/runner-manifest.test.ts`

Passed 50 tests, 0 failed, and 201 assertions.

`bun run typecheck` exited 0 (`tsc --noEmit`). Targeted Biome passed for the
six Task 3 source/test files, and `git diff --check` passed.

### Fix-round self-review

- The deterministic I3 test swaps the selected run's `home` directory for an
  external symlink at the attempted leaf open; the retained snapshot still
  contains the original bytes. The pinned recursive walker also closes the
  race during directory enumeration, not only during the final file read.
- The I4 test exercises the actual unauthenticated conversation adapter and
  replaces `checks.json` between admitted metadata and snapshot copy; the
  adapter refuses the identity mismatch. Metadata is parsed from the admitted
  bytes, while the copy rechecks their `{size,sha256}` identity.
- The N1 test uses a real `writeAttemptManifest` output with a home session
  that the runner manifest excludes. It verifies the raw session is retained,
  `manifest_coverage` names the curated exception, the exact uncovered source
  path is recorded, and the limitation is truthful.
- `assertLogicalEvidence` remains the dedicated Task 4 validator: generic
  `inventoryFiles`/`assertInventory` are still exhaustive and include
  `index.json`, while the logical validator excludes only the derived index.
  Task 4 reference reads should use `readPinnedRegularFile` where they read
  retained source or checker-visible evidence paths.
- Terminal source behavior remains unchanged. `prepareRetainedInput` reads
  terminal verdicts and writes only a disjoint snapshot; initial private
  conversation preparation may derive availability/index metadata before
  sealing, and must remain the Task 7 initial-run path.

No unresolved issues were found in the scoped diff. The source run, manifests,
indexes, verdicts, historical checks, and previous grades remain unchanged by
retained preparation.
