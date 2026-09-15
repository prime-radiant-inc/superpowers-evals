import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Recipe, RecipeSchema } from '../src/contracts/grading.ts';
import {
  loadRecipe,
  parseRubric,
  splitRubric,
  validateAssignments,
} from '../src/grading/recipe.ts';
import { createGradingFixture } from './grading-fixture.ts';

test('parseRubric keeps raw bytes and donor-compatible multiline criterion semantics', () => {
  const raw = [
    '---',
    'id: story-001',
    'title: Review story',
    'status: ready',
    'tags: quality, retained',
    'stakeholder: reviewer',
    '---',
    '',
    'Shared description.',
    '',
    '## Acceptance Criteria',
    '- First criterion wraps over',
    '  a continuation line',
    '- Second criterion is complete',
    '',
    '## Notes',
    'This is outside the rubric.',
  ].join('\n');
  const rubric = parseRubric(raw);

  expect(rubric.raw).toBe(raw);
  expect(rubric.sha256).toBe(createHash('sha256').update(raw).digest('hex'));
  expect(rubric.card_id).toBe('story-001');
  expect(rubric.title).toBe('Review story');
  expect(rubric.description).toBe('Shared description.');
  expect(rubric.criteria).toEqual([
    {
      criterion_id: 'criterion-001',
      text: 'First criterion wraps over a continuation line',
    },
    { criterion_id: 'criterion-002', text: 'Second criterion is complete' },
  ]);
});

test('parseRubric rejects a missing or empty acceptance-criteria section', () => {
  expect(() =>
    parseRubric('---\nid: story-001\ntitle: Empty\n---\nDescription only.'),
  ).toThrow();
  expect(() =>
    parseRubric(
      [
        '---',
        'id: story-001',
        'title: Empty',
        '---',
        'Description.',
        '',
        '## Acceptance Criteria',
        '-   ',
      ].join('\n'),
    ),
  ).toThrow();
});

test('splitRubric preserves metadata and original criterion order while selecting a subset', () => {
  const rubric = parseRubric(
    [
      '---',
      'id: story-001',
      'title: Review story',
      'status: ready',
      'tags: quality, retained',
      'stakeholder: reviewer',
      '---',
      '',
      'Shared description.',
      '',
      '## Acceptance Criteria',
      '- First criterion',
      '- Second criterion',
      '- Third criterion',
    ].join('\n'),
  );
  const split = splitRubric(rubric, ['criterion-003', 'criterion-001']);
  const reparsed = parseRubric(split);

  expect(split).toContain('id: story-001');
  expect(split).toContain('status: ready');
  expect(split).toContain('tags: quality, retained');
  expect(split).toContain('stakeholder: reviewer');
  expect(reparsed.description).toBe(rubric.description);
  expect(reparsed.criteria).toEqual([
    { criterion_id: 'criterion-001', text: 'First criterion' },
    { criterion_id: 'criterion-002', text: 'Third criterion' },
  ]);
});

test('splitRubric rejects empty, duplicate, and unknown criterion selections', () => {
  const rubric = parseRubric(
    '---\nid: story-001\ntitle: Story\n---\nBody\n\n## Acceptance Criteria\n- One\n- Two\n',
  );
  expect(() => splitRubric(rubric, [])).toThrow();
  expect(() =>
    splitRubric(rubric, ['criterion-001', 'criterion-001']),
  ).toThrow();
  expect(() => splitRubric(rubric, ['criterion-999'])).toThrow();
});

test('validateAssignments requires exact one-time coverage of every rubric criterion', () => {
  const rubric = parseRubric(
    '---\nid: story-001\ntitle: Story\n---\nBody\n\n## Acceptance Criteria\n- One\n- Two\n',
  );
  const check = (criteria: string[]): Recipe['checks'][number] => ({
    id: 'check-001',
    checker: './checkers/checker.mjs',
    criteria,
    timeout_seconds: 30,
  });
  const recipe = (criteria: string[]): Recipe => ({
    schema_version: 1,
    name: 'fixture',
    rubric: 'retained',
    checks: [check(criteria)],
  });

  expect(() =>
    validateAssignments(recipe(['criterion-001', 'criterion-001']), rubric),
  ).toThrow();
  expect(() =>
    validateAssignments(recipe(['criterion-001', 'criterion-999']), rubric),
  ).toThrow();
  expect(() =>
    validateAssignments(recipe(['criterion-001']), rubric),
  ).toThrow();
  expect(() =>
    validateAssignments(recipe(['criterion-001', 'criterion-002']), rubric),
  ).not.toThrow();
});

test('loadRecipe parses strict YAML and preserves recipe-relative and absolute selectors', () => {
  const fixture = createGradingFixture();
  try {
    const recipe = loadRecipe(fixture.recipePath);
    expect(recipe.schema_version).toBe(1);
    expect(recipe.rubric).toBe('./rubric.md');
    expect(recipe.checks[0]?.checker).toBe('./checkers/checker.mjs');

    const absoluteRecipePath = join(fixture.root, 'absolute-recipe.yaml');
    const absoluteRubric = join(fixture.root, 'rubric.md');
    const absoluteChecker = fixture.checkerPath;
    writeFileSync(
      absoluteRecipePath,
      [
        'schema_version: 1',
        'name: absolute',
        `rubric: ${absoluteRubric}`,
        'checks:',
        '  - id: check-001',
        `    checker: ${absoluteChecker}`,
        '    criteria: [criterion-001, criterion-002]',
        '    timeout_seconds: 30',
      ].join('\n'),
    );
    expect(loadRecipe(absoluteRecipePath).rubric).toBe(absoluteRubric);
    expect(loadRecipe(absoluteRecipePath).checks[0]?.checker).toBe(
      absoluteChecker,
    );
  } finally {
    fixture.cleanup();
  }
});

test('recipe schema rejects unknown versions, extra keys, unsafe ids, and invalid timeouts', () => {
  const base = {
    schema_version: 1,
    name: 'fixture',
    rubric: 'retained',
    checks: [
      {
        id: 'check-001',
        checker: './checkers/checker.mjs',
        criteria: ['criterion-001'],
        timeout_seconds: 30,
      },
    ],
  };
  expect(RecipeSchema.safeParse(base).success).toBe(true);
  expect(RecipeSchema.safeParse({ ...base, schema_version: 2 }).success).toBe(
    false,
  );
  expect(RecipeSchema.safeParse({ ...base, extra: true }).success).toBe(false);
  expect(
    RecipeSchema.safeParse({
      ...base,
      checks: [{ ...base.checks[0], id: '../check' }],
    }).success,
  ).toBe(false);
  for (const timeout_seconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(
      RecipeSchema.safeParse({
        ...base,
        checks: [{ ...base.checks[0], timeout_seconds }],
      }).success,
    ).toBe(false);
  }
});

test('the grading fixture creates a terminal legacy run and executable checker', () => {
  const fixture = createGradingFixture();
  try {
    const verdict = JSON.parse(
      readFileSync(join(fixture.runDir, 'verdict.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(verdict['schema']).toBe(1);
    expect(verdict['finished_at']).toBe('2026-09-14T00:00:00.000Z');
    expect(readFileSync(fixture.rubricPath, 'utf8')).toContain(
      '## Acceptance Criteria',
    );
    expect(readFileSync(fixture.checkerPath, 'utf8')).toContain(
      'QUORUM_CHECK_INPUT',
    );
  } finally {
    fixture.cleanup();
  }
});
