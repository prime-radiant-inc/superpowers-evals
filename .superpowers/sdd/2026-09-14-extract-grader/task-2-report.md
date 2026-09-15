# Task 2 implementation report

## Implementation

- Added `src/contracts/grading.ts` with strict zod schemas and inferred contracts for JSON values, evidence inventories/references, rubric criteria/results, checker input/results/executions, recipes, source/input records, grade records, implementations, allocations, and `PreparedGrade`.
- Added safe single-component IDs, lowercase SHA-256 validation, normalized relative evidence paths, absolute runtime roots, finite positive deadline/timeout values, bounded scores, finite numeric/boolean metrics, unknown-version rejection, and conditional criterion-result evidence/explanation requirements.
- Added `src/grading/rubric.ts`, porting the Gauntlet story-card frontmatter and body semantics for wrapped criteria, blank-line termination, and heading termination. `parseRubric` retains raw bytes and hashes them; `splitRubric` preserves metadata/description, selects criteria in original order, serializes canonically, reparses, and verifies the normalized subset.
- Added `src/grading/recipe.ts` for strict YAML recipe loading, exact one-time assignment coverage, summary derivation, and grading exit-code precedence. Unavailable/refused/cancelled execution returns 2 before semantic failure; incomplete usage alone does not alter the code.
- Added `test/grading-fixture.ts` with a terminal legacy run, retained output, two-criterion story card, YAML recipe, executable checker, and synchronous `removeTree` cleanup.
- Added focused contract and recipe tests covering empty rubrics, multiline criteria, subset order/metadata, duplicate/unknown/missing assignments, traversal, malformed results, schema versions, strict recipe fields, summary behavior, and exit precedence.

## TDD evidence

RED:

`bun run test test/grading-contracts.test.ts test/grading-recipe.test.ts`

The intentional pre-implementation run exited 1. Both test files reported `Cannot find module '../src/contracts/grading.ts'`; Bun reported 0 pass, 2 fail, and 2 errors.

GREEN:

`bun run test test/grading-contracts.test.ts test/grading-recipe.test.ts`

Passed 13 tests, 0 failed, 67 assertions.

`bun run typecheck`

Exited 0 (`tsc --noEmit`).

`bunx biome check src/contracts/grading.ts src/grading/rubric.ts src/grading/recipe.ts test/grading-contracts.test.ts test/grading-recipe.test.ts test/grading-fixture.ts`

Exited 0 with all six files clean.

`git diff --check`

Exited 0 with no whitespace errors.

## Changed files

- `src/contracts/grading.ts`
- `src/grading/rubric.ts`
- `src/grading/recipe.ts`
- `test/grading-contracts.test.ts`
- `test/grading-recipe.test.ts`
- `test/grading-fixture.ts`
- `.superpowers/sdd/2026-09-14-extract-grader/task-2-report.md`

## Self-review

- Confirmed the donor parser behavior is reproduced locally without importing the donor checkout.
- Confirmed full-rubric raw bytes remain available through `Rubric.raw`, while split rubrics are canonical serialized subsets checked by reparsing.
- Confirmed relative containment is applied to evidence/artifact references only; recipe rubric/checker selectors remain recipe-relative or explicit absolute selectors for later resolution.
- Confirmed `PreparedGrade` includes the required per-check `connections` map with nullable credential-free connections.
- Confirmed no downstream grading service, subprocess, storage, CLI, appliance, or campaign integration was added.

## Concerns

None for Task 2. Recipe selector resolution and runtime connection agreement remain downstream responsibilities as specified.
