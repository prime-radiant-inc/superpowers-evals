import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckerInput } from '../src/contracts/grading.ts';
import { envSnapshot } from '../src/env.ts';
import { runExecutableCheck } from '../src/grading/executable.ts';
import { prepareRetainedInput } from '../src/grading/input.ts';
import { parseRubric } from '../src/grading/recipe.ts';
import { allocateGrade } from '../src/grading/store.ts';
import { createGradingFixture } from './grading-fixture.ts';

const fixtureRoot = join(import.meta.dir, 'fixtures', 'retained-grading');

function checkerInput(
  fixture: ReturnType<typeof createGradingFixture>,
  checkId: string,
  deadlineAtMs: number,
): CheckerInput {
  const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
  const retained = prepareRetainedInput(fixture.runDir, allocation);
  const rubric = parseRubric(
    readFileSync(join(fixtureRoot, 'readonly-eroFS-rubric.md'), 'utf8'),
  );
  return {
    schema_version: 1,
    invocation_id: `fixture-${checkId}`,
    check_id: checkId,
    evidence_root: retained.root,
    inventory: retained.files,
    rubric_sha256: rubric.sha256,
    criteria: rubric.criteria,
    config: {},
    connection: null,
    deadline_at_ms: deadlineAtMs,
  };
}

function checkerEnv(): Record<string, string> {
  const host = envSnapshot();
  return {
    PATH: host['PATH'] ?? '/usr/bin:/bin',
    HOME: host['HOME'] ?? '/tmp',
    LANG: 'C',
    LC_ALL: 'C',
  };
}

test('runs the read-only probe protocol and preserves writable evidence', async () => {
  const fixture = createGradingFixture();
  try {
    const reviewPath = join(
      fixture.runDir,
      'coding-agent-workdir',
      'review.txt',
    );
    const before = readFileSync(reviewPath);
    const input = checkerInput(fixture, 'readonly-eroFS', Date.now() + 5_000);
    const checkDir = join(fixture.root, 'readonly-check');
    mkdirSync(checkDir, { recursive: true });

    const result = await runExecutableCheck(
      join(fixtureRoot, 'readonly-eroFS-checker.mjs'),
      {
        input,
        checkDir,
        env: checkerEnv(),
        signal: new AbortController().signal,
      },
    );

    expect(result.status).toBe('errored');
    expect(result.error).toContain('code 23');
    expect(result.artifacts).toEqual([
      expect.objectContaining({ path: 'readonly-probe.json' }),
    ]);
    expect(
      JSON.parse(
        readFileSync(
          join(checkDir, 'artifacts', 'readonly-probe.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ status: 'writable', code: null });
    expect(readFileSync(reviewPath)).toEqual(before);
  } finally {
    fixture.cleanup();
  }
});

test('exposes readiness before cancelling the bounded checker process', async () => {
  const fixture = createGradingFixture();
  try {
    const controller = new AbortController();
    const input = checkerInput(
      fixture,
      'slow-cancellation',
      Date.now() + 60_000,
    );
    const checkDir = join(fixture.root, 'slow-check');
    const promise = runExecutableCheck(
      join(fixtureRoot, 'slow-cancellation-checker.mjs'),
      { input, checkDir, env: checkerEnv(), signal: controller.signal },
    );

    const readyPath = join(checkDir, 'artifacts', 'ready.json');
    const waitUntil = Date.now() + 2_000;
    while (!existsSync(readyPath) && Date.now() < waitUntil)
      await Bun.sleep(10);
    expect(existsSync(readyPath)).toBe(true);
    controller.abort();

    const result = await promise;
    expect(result.status).toBe('cancelled');
    expect(result.cleanup_complete).toBe(true);
    expect(result.artifacts).toEqual([
      expect.objectContaining({ path: 'ready.json' }),
    ]);
  } finally {
    fixture.cleanup();
  }
});
