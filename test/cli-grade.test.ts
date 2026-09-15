import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createGradingFixture } from './grading-fixture.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli', 'index.ts');

test('grade and grades commands publish and read an explicit retained grade', () => {
  const fixture = createGradingFixture();
  try {
    const grade = spawnSync(
      'bun',
      [
        CLI,
        'grade',
        fixture.runDir,
        '--grader',
        fixture.recipePath,
        '--grades-root',
        fixture.gradesRoot,
        '--credentials-file',
        join(fixture.root, 'missing-credentials.yaml'),
      ],
      { encoding: 'utf8' },
    );
    expect(grade.status).toBe(0);
    expect(grade.stdout).toContain('summary     pass');
    const entries = spawnSync(
      'bun',
      [
        CLI,
        'grades',
        fixture.runDir,
        '--grades-root',
        fixture.gradesRoot,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    expect(entries.status).toBe(0);
    const parsed = JSON.parse(entries.stdout) as Array<{
      grade: unknown;
      state: string;
    }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.state).toBe('terminal');
    expect(parsed[0]?.grade).not.toBeNull();
    const gradeDir = join(
      fixture.gradesRoot,
      (parsed[0]?.grade as { grade_id: string }).grade_id,
    );
    const shown = spawnSync('bun', [CLI, 'show', gradeDir], {
      encoding: 'utf8',
    });
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain('criteria');
    expect(readFileSync(join(gradeDir, 'grade.json'), 'utf8')).toContain(
      'grade_id',
    );
  } finally {
    fixture.cleanup();
  }
});

test('show marks partially complete checker accounting as unknown spend', () => {
  const fixture = createGradingFixture();
  try {
    const grade = spawnSync(
      'bun',
      [
        CLI,
        'grade',
        fixture.runDir,
        '--grader',
        fixture.recipePath,
        '--grades-root',
        fixture.gradesRoot,
        '--credentials-file',
        join(fixture.root, 'missing-credentials.yaml'),
      ],
      { encoding: 'utf8' },
    );
    expect(grade.status).toBe(0);
    const gradeId = readdirSync(fixture.gradesRoot).find((name) =>
      name.includes('-'),
    );
    expect(gradeId).toBeString();
    const gradeDir = join(fixture.gradesRoot, gradeId!);
    const gradePath = join(gradeDir, 'grade.json');
    const raw = JSON.parse(readFileSync(gradePath, 'utf8')) as {
      checks: Array<{ usage: { value: unknown; complete: boolean } }>;
    };
    raw.checks[0]!.usage.value = {
      total_input: 1,
      total_cache_create: 0,
      total_cache_read: 0,
      total_output: 1,
      total_tokens: 2,
      model: 'fixture',
      models: {},
      est_cost_usd: 1,
      unpriced_models: [],
      approximations: [],
      pricing_as_of: null,
    };
    raw.checks[0]!.usage.complete = false;
    writeFileSync(gradePath, `${JSON.stringify(raw, null, 2)}\n`);
    const shown = spawnSync('bun', [CLI, 'show', gradeDir], {
      encoding: 'utf8',
    });
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain('grading spend (known)  $1.000000');
    expect(shown.stdout).toContain('grading spend (unknown)  present');
  } finally {
    fixture.cleanup();
  }
});
