# Retained grading qualification — 2026-09-15

## Question and status

Can retained evidence be graded again without subject execution, with replaceable
or split checkers and preserved criterion judgments, citations and history? Can
the same operation run unattended through the installed appliance helper?

The portable integration work and the native helper's EROFS and cancellation
paths are qualified. The pre-first-grade status readout was first exercised on
an older revision, fixed, and rechecked through the installed helper. These
results do not establish semantic grading accuracy.

## Configuration and evidence

- Gauntlet revision: `a838f58c1e51ee0c75d33460f52e0105f95ec7ee`.
- Quorum revision used by the installed-helper attempts that stopped in image
  preparation: `fca382644ae30823857fdf9929d49717e6eb2cd1`. The fixture commit was
  subsequently amended to `ad53568891c2e9fefe84d4c7326938aaaf71e487`; those
  helper attempts remain evidence for their original exact revision.
- Native read-only pilot revision: `ad53568891c2e9fefe84d4c7326938aaaf71e487`.
  Native supervisor and cancellation pilot revision:
  `8142254199de1aba03779c66e89a6346072f4c73`. The final pre-first-grade
  readout qualification used `1f06ed8432d1b45ad6c12656699dfd30efe81718`.
- Sources: synthetic terminal conversation, direct legacy and exported legacy
  payloads for the portable matrix; a synthetic five-file direct legacy source
  for the physical helper attempts. No live Coding-Agent or paid provider was
  used.
- Recipes: whole-rubric Gauntlet assessment and split Gauntlet/custom assessment
  against a scripted loopback endpoint; a deterministic read-only probe and a
  bounded cancellation checker for helper qualification.
- The physical helper used a private configuration, private repositories/results
  and grading root, and an intentionally absent credential bundle.

Local qualification artifacts are retained under
[`.superpowers/qualification/2026-09-14-extract-grader/`](../../.superpowers/qualification/2026-09-14-extract-grader/).
They are ignored workspace evidence, not portable committed fixtures. Checker
fixtures are committed under
[`test/fixtures/retained-grading/`](../../test/fixtures/retained-grading/).

## Portable checkpoints

The real Gauntlet CLI matrix checkpoint passed **1 test, 135 assertions**, with
`GAUNTLET_ROOT` explicitly pointing to the revision above. It exercised all three
source types with whole and split recipes, structured criterion fields and
citations, separate grade identities, source inventory preservation, report
repair, and timeout with unknown usage. A preload at the actual grading CLI
subprocess boundary observed Gauntlet and custom-checker child launches and
rejected every other child command; setup, old checks and Coding-Agent sentinels
recorded zero launches. The earlier controller-owned output is in the
[checkpoint log](../../.superpowers/qualification/2026-09-14-extract-grader/task-10-matrix-wip-checkpoint.log),
and the final matrix execution is retained in the
[Quorum full-check log](../../.superpowers/qualification/2026-09-14-extract-grader/quorum-final-check.log).

The portable helper integration passed **3 tests, 35 assertions**. It drives the
actual Commander helper dispatch for grade submission and state-only
status/show/costs/cancel, plus separate read-only mount construction and real
credential-projected checker children. The process fixture is portable evidence
for the projection boundary; it is not a Docker mount claim.

The short positive-deadline property passed **1 test, 1 assertion** through the
existing injected process runtime. Existing real process lifecycle tests remain
in the full suite; this avoids treating host startup jitter as a grading
semantic result.

The preceding appliance lifecycle/locking implementation at Quorum
`8b432842ce52eb6958578ac7c9af6527e289ef74` passed its seven covering suites on
Darwin and Linux: **150 tests, 769 assertions**. The
[Linux log](../../.superpowers/qualification/2026-09-14-extract-grader/task-9-fix-2-linux-check.log)
is retained. This is scoped regression evidence, separate from the native helper
jobs below and from the final whole-repository check.

Gauntlet's unchanged revision passed its repository check: **1,570 tests passed,
2 skipped, 4,286 assertions**, plus typecheck and UI builds. See the
[Gauntlet check log](../../.superpowers/qualification/2026-09-14-extract-grader/gauntlet-full-check.log).

The final sequential Quorum check passed **4,035 tests, 14 skipped, 22,208
assertions** across 285 files in 382.16 seconds, followed by the dashboard
check with **144 tests, 393 assertions** across 8 files. `bun run quorum check`
then exited 0 with **96 ok rows**. The persistent
[Quorum full-check log](../../.superpowers/qualification/2026-09-14-extract-grader/quorum-final-check.log)
and [scenario-validation log](../../.superpowers/qualification/2026-09-14-extract-grader/quorum-final-scenarios.log)
contain the exact commands and output.

The exact executable, whole recipe and rubric printed in `docs/grading.md` were
extracted and exercised through ordinary `quorum grade` and `quorum show --json`
commands. A matching review exited 0, a nonmatching review exited 1, and a
missing review exited 2 with `not_assessed` rows. All three retained artifact
citations and left source files unchanged. See
[example validation](../../.superpowers/qualification/2026-09-14-extract-grader/docs-example-validation.json).
The first test fixture used Darwin's `/var` symlink alias and was refused by the
source-path checks; resolving the fixture's real path allowed the runs above.

## Physical installed-helper attempts: negative results

Each submission used the real installed `evals-appliance grade` path. The helper
persisted a job and attempted the repository's normal container image build.

| Job | Observed result |
| --- | --- |
| `job-20260915T223349Z-8585` | The private controller lacked Buildx; Docker refused `--build-context`. No grader container started. |
| `job-20260915T223610Z-76b4` | After installing stock Buildx, the controller's disabled network prevented registry authorization during the build. No grader container started. |
| `job-20260915T223751Z-fc61` | With registry access available, the pinned base image exposed only amd64 while the local Docker host defaulted to arm64. No grader container started. |
| `job-20260915T224054Z-f4a8` | With the private Docker launcher selecting amd64, the build progressed through image pull and dependency installation. Bun 1.3.14 Linux x64 crashed at `gauntlet config --json` under emulation, with a no-AVX warning and illegal-instruction/segmentation-fault output. No grader container started. |

The fourth failure establishes a build failure in this local emulated
environment; it does not establish a defect in retained grading. Further local
environment workarounds were stopped. The controller used stock Docker/Buildx;
its private launcher only selected `DOCKER_DEFAULT_PLATFORM=linux/amd64` before
executing Docker. Repository image steps were not replaced with simulated
results.

Submission records are `helper-grade-submit-{1,2,3,4}.json` in the qualification
directory. Each job's `job.json`, stdout and stderr are under
[`appliance/state/jobs/`](../../.superpowers/qualification/2026-09-14-extract-grader/appliance/state/jobs/).
[`controller-runtime.json`](../../.superpowers/qualification/2026-09-14-extract-grader/controller-runtime.json)
records exact controller identities and environment changes.

The first attempt also exposed a product bug: a persisted grading dispatch with
no allocated grade directories made `status` return `artifact_missing`.
[`helper-grade-status-1-first.json`](../../.superpowers/qualification/2026-09-14-extract-grader/helper-grade-status-1-first.json)
preserves the observation. A regression and fix now represent the selected
sources as pending before the first grade exists. The focused RED/GREEN evidence
is recorded in the Task 10 report; the native status recheck uses `1f06ed84`.

## Native installed-helper qualification

The configured native x86_64 appliance completed the required helper
demonstrations at Quorum
`1f06ed8432d1b45ad6c12656699dfd30efe81718` and Gauntlet
`a838f58c1e51ee0c75d33460f52e0105f95ec7ee`. The authoritative summary is
[`native-qualification-final.json`](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/native-qualification-final.json).

- Read-only job `job-20260915T232902Z-e986` produced grade
  `f7b1e703-7e2b-487e-b09a-6869db424d63`, completed with summary `pass`. The
  deterministic checker attempted a new file under
  `/run/quorum/grading-evidence/source-0` and recorded Linux `EROFS` in
  `readonly-probe.json`; status, show and costs also completed successfully.
- Bounded cancellation job `job-20260915T232811Z-8c3f` produced grade
  `55e149b3-788b-4db3-a941-8b7007b8643a`, cancelled with summary
  `indeterminate`, `cleanup_complete: true`, and the ready artifact present.
  The helper returned running status/show/costs after readiness, then cancel;
  terminal status/show/costs returned cancelled and exit code 130.
- The five source files retained their original sizes and SHA-256 values;
  `source_unchanged` is true. The credential bundle was absent, no pilot
  containers or shared lease remained, and the shared image tag was restored to
  `sha256:472c7b14f2f9f83ea79c0f6826d96283e9bf2db953911918ab9d474704ccbfb0`.

The earlier `setsid` diagnostic showed that omitting `--wait` lost the child exit
status and output; the supervisor fix in
`8142254199de1aba03779c66e89a6346072f4c73` uses `setsid --wait` and is covered by
its focused regression. The first native attempt also found a private
build-context mode issue; the correction was limited to the pilot checkout and
did not change product source bytes.

## Preservation and cleanup

The original five source files retained their hashes and sizes after all four
local image-build attempts and the native qualification jobs. See the
[original inventory](../../.superpowers/qualification/2026-09-14-extract-grader/appliance-source-inventory.json)
and [local-attempt comparison](../../.superpowers/qualification/2026-09-14-extract-grader/helper-source-inventory-after-attempts.json).
The native source comparison and cleanup state are in the
[authoritative native summary](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/native-qualification-final.json).
The last private controller was removed after its job had failed and only its
init/sleep processes remained. No private controller or grader container from
these attempts remains running. The native pilot also left no containers or
shared lease and restored the shared image tag. Logs and private qualification
files remain for inspection.

## Interpretation and limits

The native helper operation is qualified for the deterministic EROFS and bounded
cancellation paths described above. Portable process tests and mount-argument
assertions support the implementation and credential projection coverage; the
native records provide the actual appliance evidence.

Semantic comparison against the retained full-review misses is a separate,
later experiment. The interface makes that comparison possible; scripted
transport checks cannot show that a replacement grader judges better.

## Post-review closing qualification

The final production change is quorum
`b23bcfd00c2ba21269b0ffe5a52b3612b4afe20d`; Gauntlet remains
`a838f58c1e51ee0c75d33460f52e0105f95ec7ee`. The later quorum commit
`89cfd0d6cb4790c7dfe48cc94d4aecc3163d9dc5` changes only the optional-child
guard in `test/grading-cli-signal.test.ts`. It does not change production
source or the installed-helper implementation qualified at `b23bcfd0`.

The full repository check at `b23bcfd0` exited 0. Biome checked 624 files with
no fixes, TypeScript compilation passed, the core suite passed **4,048 tests**
with **14 skipped, 0 failed and 22,304 assertions**, and the dashboard passed
**144 tests, 0 failed and 393 assertions**. The exact output is in the
[post-review full-check log](../../.superpowers/qualification/2026-09-14-extract-grader/quorum-post-review-check.log).

The final affected Linux run used the existing native image in an isolated
`docker run --rm --init` container because the canonical appliance host lock
configuration conflicts with unit fixtures that inject their own lock paths.
At the test-only revision `89cfd0d6`, all 11 affected files passed: **222
tests, 0 failed and 1,302 assertions**. See the
[final native affected log](../../.superpowers/qualification/2026-09-14-extract-grader/native-post-review-affected-final.log).

The negative runs retain equal billing:

- Running the affected files at `89cfd0d6` with the canonical host
  configuration produced **204 passes, 18 failures and 1,175 assertions**. The
  failures report that fixture lock requests disagree with the canonical
  appliance lock; this run was not counted as a product pass. See the
  [host-configuration failure log](../../.superpowers/qualification/2026-09-14-extract-grader/native-post-review-affected-host-config-failure.log).
- The earlier isolated run at `b23bcfd0` produced **220 passes, 2 failures and
  1,290 assertions**. Both real signal tests reached descendant settlement and
  then failed because the test helper compared an omitted child's optional
  `exitCode` with `null`. The test-only `89cfd0d6` guard correction produced the
  222-test green result above. See the
  [R-M1 negative log](../../.superpowers/qualification/2026-09-14-extract-grader/native-post-review-affected.log).

Installed helper job `job-20260916T012649Z-a429` ran the production
`b23bcfd0` checkout with Gauntlet `a838f58` and completed **2 passes, 0
failures and 0 refusals**. Exported-source grade
`3cbea44b-66db-446c-89ac-ed58d788a589` and direct-source grade
`7057e008-66d3-47db-97ce-2d4f182de86c` each matched ordinary preparation of
the source named by the frozen request across evidence digest, complete file
inventory, completion, historical checks, limitations, provenance and source
identity. Both retained the raw session and the passing and failing historical
checks while excluding prior judge text. Their checkers observed actual Linux
`EROFS`, and both checks recorded `cleanup_complete: true`. The
[authoritative closing record](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-qualification-final.json),
[parity record](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-parity.json),
[status](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-status.json),
[show](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-show.json),
and [costs](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-costs.json)
preserve the exact helper results.

All 19 original source entries, including the dependency and unrelated-home
symlinks omitted from checker input, remained unchanged. The asserted-empty
credential scope left no credential bundle; no pilot container or shared lease
remained. Cleanup restored the original shared image
`sha256:472c7b14f2f9f83ea79c0f6826d96283e9bf2db953911918ab9d474704ccbfb0`,
and the canonical appliance doctor finished healthy. See the
[post-run inventory](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-after.json),
[cleanup record](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-cleanup.json),
and [canonical doctor](../../.superpowers/qualification/2026-09-14-extract-grader/native-appliance/records/post-review-canonical-doctor.json).

The earlier bounded-cancellation result remains revision-scoped evidence and
was not rerun or attributed to this parity job. This closing qualification
establishes retained-input parity, helper operation, read-only evidence and
cleanup for the recorded fixtures. It makes no claim about semantic grading
accuracy.
