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
- Confirmed relative containment is applied to evidence/artifact references only; `loadRecipe` resolves recipe-relative rubric/checker selectors while retaining explicit absolute selectors.
- Confirmed `PreparedGrade` includes the required per-check `connections` map with nullable credential-free connections.
- Confirmed no downstream grading service, subprocess, storage, CLI, appliance, or campaign integration was added.

## Concerns

None for Task 2. Runtime connection agreement remains a downstream responsibility as specified.

## Fix round 1

### Review findings addressed

- `loadRecipe` now resolves relative rubric and checker selectors against the recipe directory, while preserving the `retained` rubric sentinel, the builtin `gauntlet-assess` checker sentinel, and explicit absolute selectors.
- `PreparedGrade.connections` now requires exactly one nullable entry for every recipe check and uses safe check IDs as keys.
- Optional rubric `parent` and `stakeholder` metadata now follow the donor parser's truthiness semantics. `parent` accepts Gauntlet-valid values such as `../historical-parent`; only the card ID is validated as a safe ID.
- The fixture checker keeps its source review at `coding-agent-workdir/review.txt` and emits the normalized retained evidence reference `output/review.txt`.

### TDD evidence

Regression tests were added before the production fixes. The intentional RED run:

`bun run test test/grading-contracts.test.ts test/grading-recipe.test.ts`

exited 1 with 12 passing and 4 failing tests (69 assertions). The four failures covered the empty connections map, unresolved relative rubric selector, unsafe validation of the donor-compatible parent value, and the non-normalized fixture evidence path.

The fix GREEN run:

`bun run test test/grading-contracts.test.ts test/grading-recipe.test.ts`

passed 16 tests, 0 failed, and 80 assertions.

Covering tests:

- `prepared grades freeze exactly one nullable connection entry per recipe check`
- `loadRecipe resolves recipe-relative selectors and preserves sentinels and absolute selectors`
- `splitRubric mirrors donor truthiness for optional parent and stakeholder metadata`
- `the fixture checker emits normalized retained evidence references`

Additional verification:

`bun run typecheck` exited 0 (`tsc --noEmit`).

`bunx biome check src/contracts/grading.ts src/grading/rubric.ts src/grading/recipe.ts test/grading-contracts.test.ts test/grading-recipe.test.ts test/grading-fixture.ts` exited 0 with all six files clean.

`git diff --check` exited 0 with no whitespace errors.

### Fix self-review

- Selector normalization is applied only after the recipe file's absolute path is known and is revalidated through `RecipeSchema`.
- Connection validation compares both key sets and cardinality; effective connection nullability is supplied by preparation/runtime resolution.
- The donor parser's optional metadata semantics are preserved without widening any runtime path contract.
- The Windows path observation from review is deferred separately per the task direction.

## Fix round 2

### Review finding addressed

- Removed the `PreparedGradeSchema` inference that an absent `RecipeCheck.credential` requires a `null` connection. The schema still requires exact safe-keyed per-check coverage and nullable connection values, while preparation/runtime resolution remains authoritative for whether an effective connection is present. This preserves the internal initial default's non-null connection provenance without a credential-registry reference.

### TDD evidence

The regression was adjusted first so a credential-free recipe check may freeze a non-null effective connection while the existing `null` and exact-key coverage cases remain required. The intentional RED run:

`bun run test test/grading-contracts.test.ts`

exited 1 with 5 passing and 1 failing test (34 assertions). The failing assertion was the non-null connection case in `prepared grades freeze exactly one nullable connection entry per recipe check`.

The fix GREEN run:

`bun run test test/grading-contracts.test.ts`

passed 6 tests, 0 failed, and 34 assertions.

Additional verification:

`bun run typecheck` exited 0 (`tsc --noEmit`).

`bunx biome check src/contracts/grading.ts test/grading-contracts.test.ts` exited 0 with both files clean.

`git diff --check` exited 0 with no whitespace errors.

### Fix self-review

- Exact key-set and safe-key validation remain unchanged.
- Both `null` and non-null effective connections are accepted for a check without a registry credential reference.
- No downstream connection resolver or runtime behavior was changed.
