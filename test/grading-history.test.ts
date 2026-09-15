import { expect, test } from 'bun:test';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { renderGradeHistory } from '../src/cli/render-grade.ts';
import { listGradeHistory } from '../src/grading/history.ts';
import { gradeRetainedRuns } from '../src/grading/service.ts';
import { createGradingFixture } from './grading-fixture.ts';

test('history includes terminal grades and allocated requests without hiding incomplete work', async () => {
  const fixture = createGradingFixture();
  try {
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(grades[0]?.status).toBe('completed');
    const terminal = listGradeHistory(fixture.runDir, fixture.gradesRoot);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.state).toBe('terminal');

    unlinkSync(join(fixture.gradesRoot, grades[0]!.grade_id, 'grade.json'));
    const history = listGradeHistory(fixture.runDir, fixture.gradesRoot);
    expect(history).toHaveLength(1);
    expect(history[0]?.state).toBe('incomplete');
    expect(history[0]?.grade).toBeNull();
    expect(renderGradeHistory(history)).toContain('incomplete');
  } finally {
    fixture.cleanup();
  }
});

test('history does not merge a grade from another same-basename source', async () => {
  const first = createGradingFixture();
  const second = createGradingFixture();
  try {
    await gradeRetainedRuns({
      runPaths: [first.runDir],
      recipePath: first.recipePath,
      gradesRoot: first.gradesRoot,
      credentialsPath: join(first.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(listGradeHistory(second.runDir, first.gradesRoot)).toHaveLength(0);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
