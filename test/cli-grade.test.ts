import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
