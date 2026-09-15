import { expect, test } from 'bun:test';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { renderGradeHistory } from '../src/cli/render-grade.ts';
import type { PreparedGrade } from '../src/contracts/grading.ts';
import { listGradeHistory } from '../src/grading/history.ts';
import { prepareConversationInput } from '../src/grading/input.ts';
import { loadRecipe, parseRubric } from '../src/grading/recipe.ts';
import { gradeRetainedRuns } from '../src/grading/service.ts';
import {
  allocateGrade,
  allocateInitialGrade,
  freezeRequest,
} from '../src/grading/store.ts';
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

    const gradePath = join(
      fixture.gradesRoot,
      grades[0]!.grade_id,
      'grade.json',
    );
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
    const partialHistory = listGradeHistory(fixture.runDir, fixture.gradesRoot);
    expect(renderGradeHistory(partialHistory)).toContain(
      'grading spend (known, unique grade IDs)  $1.000000',
    );
    expect(renderGradeHistory(partialHistory)).toContain(
      'grading spend (unknown)  present',
    );

    unlinkSync(gradePath);
    const history = listGradeHistory(fixture.runDir, fixture.gradesRoot);
    expect(history).toHaveLength(1);
    expect(history[0]?.state).toBe('incomplete');
    expect(history[0]?.grade).toBeNull();
    expect(renderGradeHistory(history)).toContain('incomplete');
    expect(renderGradeHistory(history)).toContain(
      'grading spend (unknown)  present',
    );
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

test('history keeps real allocation placeholders and refused terminal records visible', async () => {
  const fixture = createGradingFixture();
  try {
    const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
    expect(listGradeHistory(fixture.runDir, fixture.gradesRoot)).toEqual([
      expect.objectContaining({
        gradeDir: allocation.gradeDir,
        grade: null,
        state: 'incomplete',
      }),
    ]);

    const refused = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath: join(fixture.root, 'missing-recipe.yaml'),
      gradesRoot: join(fixture.root, 'refused-grades'),
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(refused[0]?.status).toBe('refused');
    expect(
      listGradeHistory(fixture.runDir, join(fixture.root, 'refused-grades')),
    ).toEqual([
      expect.objectContaining({
        grade: expect.objectContaining({ status: 'refused' }),
        state: 'terminal',
      }),
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('history keeps a frozen incomplete initial request visible before terminal publication', () => {
  const fixture = createGradingFixture();
  const runDir = join(fixture.root, 'initial-conversation');
  try {
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'stopped',
        endpoint: null,
        reason: 'operator stopped before publication',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: null,
      }),
    );
    writeFileSync(join(evidence, 'output', 'review.txt'), 'partial\n');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({ files: ['conversation.json', 'output/review.txt'] }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );

    const allocation = allocateInitialGrade(runDir);
    const input = prepareConversationInput(runDir);
    const rubric = parseRubric(readFileSync(fixture.rubricPath, 'utf8'));
    const recipe = loadRecipe(fixture.recipePath);
    const prepared: PreparedGrade = {
      allocation,
      input,
      rubric,
      recipe,
      recipePath: fixture.recipePath,
      recipeBytes: readFileSync(fixture.recipePath, 'utf8'),
      implementations: [
        {
          check_id: 'check-001',
          kind: 'executable',
          path: fixture.checkerPath,
          sha256: '0'.repeat(64),
          source_revision: null,
          runtime_version: 'bun-test',
        },
      ],
      connections: { 'check-001': null },
    };

    freezeRequest(prepared);
    expect(listGradeHistory(runDir, fixture.gradesRoot)).toEqual([
      expect.objectContaining({
        gradeDir: allocation.gradeDir,
        grade: null,
        state: 'incomplete',
      }),
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('history authenticates legacy content and rejects an unrelated initial copy', async () => {
  const fixture = createGradingFixture();
  const unrelated = createGradingFixture();
  try {
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    const gradeDir = join(fixture.gradesRoot, grades[0]!.grade_id);
    writeFileSync(
      join(fixture.runDir, 'coding-agent-workdir', 'review.txt'),
      'replaced\n',
    );
    expect(listGradeHistory(fixture.runDir, fixture.gradesRoot)).toHaveLength(
      0,
    );

    const copied = join(unrelated.runDir, 'grading', grades[0]!.grade_id);
    mkdirSync(join(unrelated.runDir, 'grading'), { recursive: true });
    cpSync(gradeDir, copied, { recursive: true });
    expect(listGradeHistory(unrelated.runDir, fixture.gradesRoot)).toHaveLength(
      0,
    );
  } finally {
    fixture.cleanup();
    unrelated.cleanup();
  }
});

test('history authenticates a moved initial grade by stable legacy facts', async () => {
  const fixture = createGradingFixture();
  const movedRoot = join(fixture.root, 'moved-run');
  try {
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    const gradeDir = join(fixture.gradesRoot, grades[0]!.grade_id);
    renameSync(fixture.runDir, movedRoot);
    expect(listGradeHistory(movedRoot, fixture.gradesRoot)).toEqual([
      expect.objectContaining({
        grade: expect.objectContaining({ status: 'completed' }),
        state: 'terminal',
      }),
    ]);
    expect(gradeDir).toContain(fixture.gradesRoot);
  } finally {
    fixture.cleanup();
  }
});

test('history matches terminal conversation input after deriving availability', async () => {
  const fixture = createGradingFixture();
  const runDir = join(fixture.root, 'conversation-run');
  try {
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: {
          path: 'output/review.txt',
          quote: 'Known defect identified',
        },
      }),
    );
    writeFileSync(
      join(evidence, 'output', 'review.txt'),
      'Known defect identified\n',
    );
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({ files: ['conversation.json', 'output/review.txt'] }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    writeFileSync(
      join(runDir, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    const grades = await gradeRetainedRuns({
      runPaths: [runDir],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(grades[0]?.status).toBe('completed');
    expect(listGradeHistory(runDir, fixture.gradesRoot)).toEqual([
      expect.objectContaining({
        grade: expect.objectContaining({ status: 'completed' }),
        state: 'terminal',
      }),
    ]);
  } finally {
    fixture.cleanup();
  }
});
