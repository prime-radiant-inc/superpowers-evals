import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  CriterionResult,
  GradeRecord,
  PreparedGrade,
} from '../src/contracts/grading.ts';
import { inventoryFiles } from '../src/grading/files.ts';
import {
  prepareConversationInput,
  prepareRetainedInput,
} from '../src/grading/input.ts';
import { loadRecipe, parseRubric } from '../src/grading/recipe.ts';
import {
  allocateGrade,
  allocateInitialGrade,
  freezeRequest,
  publishGrade,
} from '../src/grading/store.ts';
import { createGradingFixture } from './grading-fixture.ts';

const hash = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const result = (criterionId: string): CriterionResult => ({
  criterion_id: criterionId,
  verdict: 'pass',
  observation: 'The retained output supports the criterion.',
  basis: 'The checker inspected the retained output.',
  limitations: '',
  evidence: [{ kind: 'input', path: 'output/review.txt' }],
});

function preparedFixture(
  fixture: ReturnType<typeof createGradingFixture>,
  allocation: ReturnType<typeof allocateGrade>,
): PreparedGrade {
  const input = prepareRetainedInput(fixture.runDir, allocation);
  const rubric = parseRubric(readFileSync(fixture.rubricPath, 'utf8'));
  const recipe = loadRecipe(fixture.recipePath);
  return {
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
        sha256: hash(readFileSync(fixture.checkerPath, 'utf8')),
        source_revision: null,
        runtime_version: 'bun-test',
      },
    ],
    connections: { 'check-001': null },
  };
}

function completedGrade(
  allocation: ReturnType<typeof allocateGrade>,
  requestSha256: string,
): GradeRecord {
  const criteria = [result('criterion-001'), result('criterion-002')];
  return {
    schema_version: 1,
    grade_id: allocation.gradeId,
    source: {
      key: allocation.sourcePath,
      path: allocation.sourcePath,
      run_id: 'legacy-run',
      mode: 'legacy',
    },
    source_path: allocation.sourcePath,
    created_at: '2026-09-14T00:00:00.000Z',
    finished_at: '2026-09-14T00:01:00.000Z',
    status: 'completed',
    request_sha256: requestSha256,
    checks: [
      {
        check_id: 'check-001',
        status: 'completed',
        result: {
          schema_version: 1,
          invocation_id: 'invocation-001',
          check_id: 'check-001',
          criteria,
        },
        usage: { value: null, complete: false },
        accounting_source: 'none',
        artifacts: [],
        error: null,
        cleanup_complete: true,
      },
    ],
    criteria,
    summary: 'pass',
    error: null,
  };
}

test('allocation creates independent UUID directories and discoverable request placeholders', () => {
  const fixture = createGradingFixture();
  try {
    const first = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const second = allocateGrade(fixture.gradesRoot, fixture.runDir);

    expect(first.gradeId).not.toBe(second.gradeId);
    expect(first.gradeDir).not.toBe(second.gradeDir);
    expect(readdirSync(fixture.gradesRoot).sort()).toEqual(
      [first.gradeId, second.gradeId].sort(),
    );
    for (const allocation of [first, second]) {
      expect(existsSync(join(allocation.gradeDir, 'request.json'))).toBe(true);
      expect(
        JSON.parse(
          readFileSync(join(allocation.gradeDir, 'request.json'), 'utf8'),
        ),
      ).toMatchObject({
        schema_version: 1,
        status: 'allocated',
        grade_id: allocation.gradeId,
        source_path: allocation.sourcePath,
      });
    }
  } finally {
    fixture.cleanup();
  }
});

test('retained allocation refuses canonical source overlap before mutating the source', () => {
  const fixture = createGradingFixture();
  try {
    const before = inventoryFiles(fixture.runDir);
    const mode = statSync(fixture.runDir).mode;

    expect(() =>
      allocateGrade(join(fixture.runDir, 'grades'), fixture.runDir),
    ).toThrow(/overlap|source|grade/i);
    expect(inventoryFiles(fixture.runDir)).toEqual(before);
    expect(statSync(fixture.runDir).mode).toBe(mode);
    expect(existsSync(join(fixture.runDir, 'grades'))).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test('initial allocation explicitly permits private run grading before terminal publication', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'initial-run');
    mkdirSync(runDir, { recursive: true });
    const allocation = allocateInitialGrade(runDir);

    expect(allocation.gradeDir.startsWith(join(runDir, 'grading'))).toBe(true);
    expect(existsSync(join(allocation.gradeDir, 'request.json'))).toBe(true);

    const terminalRun = join(fixture.root, 'terminal-initial-run');
    mkdirSync(terminalRun, { recursive: true });
    writeFileSync(join(terminalRun, 'verdict.json'), '{}\n');
    const before = inventoryFiles(terminalRun);
    expect(() => allocateInitialGrade(terminalRun)).toThrow(/terminal|sealed/i);
    expect(inventoryFiles(terminalRun)).toEqual(before);
  } finally {
    fixture.cleanup();
  }
});

test('initial allocation remains usable when the request is frozen before terminal publication', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'initial-conversation');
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
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({ files: ['conversation.json', 'output/answer.txt'] }),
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
          sha256: hash(readFileSync(fixture.checkerPath, 'utf8')),
          source_revision: null,
          runtime_version: 'bun-test',
        },
      ],
      connections: { 'check-001': null },
    };

    expect(freezeRequest(prepared)).toMatch(/^[a-f0-9]{64}$/);
    expect(
      JSON.parse(
        readFileSync(join(allocation.gradeDir, 'request.json'), 'utf8'),
      ),
    ).toMatchObject({ status: 'frozen', grade_id: allocation.gradeId });
  } finally {
    fixture.cleanup();
  }
});

test('freezeRequest binds evidence and selected connection metadata and cannot mutate a frozen request', () => {
  const fixture = createGradingFixture();
  try {
    const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const prepared = preparedFixture(fixture, allocation);
    const requestSha256 = freezeRequest(prepared);
    const requestPath = join(allocation.gradeDir, 'request.json');
    const requestBytes = readFileSync(requestPath);

    expect(requestSha256).toBe(hash(requestBytes.toString('utf8')));
    expect(JSON.parse(requestBytes.toString('utf8'))).toMatchObject({
      schema_version: 1,
      status: 'frozen',
      grade_id: allocation.gradeId,
      evidence: {
        sha256: prepared.input.sha256,
        files: expect.arrayContaining([
          expect.objectContaining({ path: 'output/review.txt' }),
          expect.objectContaining({ path: 'availability.json' }),
        ]),
      },
      connections: { 'check-001': null },
    });

    expect(() => freezeRequest(prepared)).toThrow(/already frozen/);
    expect(readFileSync(requestPath)).toEqual(requestBytes);
  } finally {
    fixture.cleanup();
  }
});

test('publishGrade writes Markdown and publishes one terminal JSON without replacement', () => {
  const fixture = createGradingFixture();
  try {
    const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const prepared = preparedFixture(fixture, allocation);
    const requestSha256 = freezeRequest(prepared);
    const grade = completedGrade(allocation, requestSha256);
    const markdown = '# Fixture grade\n';

    publishGrade(allocation, grade, markdown);
    expect(readFileSync(join(allocation.gradeDir, 'grade.md'), 'utf8')).toBe(
      markdown,
    );
    const terminal = readFileSync(join(allocation.gradeDir, 'grade.json'));
    expect(JSON.parse(terminal.toString('utf8'))).toEqual(grade);

    expect(() =>
      publishGrade(allocation, { ...grade, summary: 'fail' }, '# changed\n'),
    ).toThrow();
    expect(readFileSync(join(allocation.gradeDir, 'grade.json'))).toEqual(
      terminal,
    );
    expect(readFileSync(join(allocation.gradeDir, 'grade.md'), 'utf8')).toBe(
      markdown,
    );
  } finally {
    fixture.cleanup();
  }
});

test('refused grades remain terminal history with an explicit error and source may be unknown', () => {
  const fixture = createGradingFixture();
  try {
    const allocation = allocateGrade(
      fixture.gradesRoot,
      join(fixture.root, 'missing-run'),
    );
    const requestBytes = readFileSync(
      join(allocation.gradeDir, 'request.json'),
    );
    const refused: GradeRecord = {
      schema_version: 1,
      grade_id: allocation.gradeId,
      source: null,
      source_path: allocation.sourcePath,
      created_at: '2026-09-14T00:00:00.000Z',
      finished_at: '2026-09-14T00:00:01.000Z',
      status: 'refused',
      request_sha256: hash(requestBytes.toString('utf8')),
      checks: [],
      criteria: [],
      summary: 'indeterminate',
      error: 'source is active or unavailable',
    };

    publishGrade(allocation, refused, 'refused\n');
    expect(
      JSON.parse(readFileSync(join(allocation.gradeDir, 'grade.json'), 'utf8')),
    ).toEqual(refused);
  } finally {
    fixture.cleanup();
  }
});

test('request and evidence identities exclude allocation paths and preserve source bytes', () => {
  const fixture = createGradingFixture();
  try {
    const before = readFileSync(
      join(fixture.runDir, 'coding-agent-workdir', 'review.txt'),
    );
    const first = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const second = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const firstPrepared = preparedFixture(fixture, first);
    const secondPrepared = preparedFixture(fixture, second);

    expect(firstPrepared.input.sha256).toBe(secondPrepared.input.sha256);
    expect(
      readFileSync(join(fixture.runDir, 'coding-agent-workdir', 'review.txt')),
    ).toEqual(before);
  } finally {
    fixture.cleanup();
  }
});
