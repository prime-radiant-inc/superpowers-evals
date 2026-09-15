import { expect, test } from 'bun:test';
import {
  type CheckerExecution,
  CheckerInputSchema,
  CheckerResultSchema,
  type CriterionResult,
  CriterionResultSchema,
  EvidenceFileSchema,
  EvidenceRefSchema,
  type GradeRecord,
  GradeRecordSchema,
  PreparedGradeSchema,
} from '../src/contracts/grading.ts';
import { gradeSummary, gradingExitCode } from '../src/grading/recipe.ts';

const inputEvidence = {
  kind: 'input' as const,
  path: 'output/review.txt',
};

const row: CriterionResult = {
  criterion_id: 'criterion-001',
  verdict: 'fail',
  observation: 'Required finding omitted',
  basis: 'The inspected delivery is complete',
  limitations: '',
  evidence: [inputEvidence],
};

const unavailable: CriterionResult = {
  criterion_id: 'criterion-002',
  verdict: 'not_assessed',
  observation: '',
  basis: '',
  limitations: 'Checker timed out',
  evidence: [],
};

const passRow: CriterionResult = {
  criterion_id: 'criterion-001',
  verdict: 'pass',
  observation: 'The required finding is present',
  basis: 'The inspected delivery satisfies the criterion',
  limitations: '',
  evidence: [inputEvidence],
};

const tokenUsage = {
  total_input: 0,
  total_cache_create: 0,
  total_cache_read: 0,
  total_output: 0,
  total_tokens: 0,
  model: null,
  models: {},
  est_cost_usd: null,
  unpriced_models: [],
  approximations: [],
  pricing_as_of: null,
};

function execution(
  status: CheckerExecution['status'],
  result: CheckerExecution['result'],
): CheckerExecution {
  return {
    check_id: 'check-001',
    status,
    result,
    usage: { value: null, complete: false },
    accounting_source: 'none',
    artifacts: [],
    error: status === 'completed' ? null : 'checker unavailable',
    cleanup_complete: true,
  };
}

function grade(
  criteria: CriterionResult[],
  options: {
    status?: GradeRecord['status'];
    checks?: CheckerExecution[];
  } = {},
): GradeRecord {
  return {
    schema_version: 1,
    grade_id: 'grade-001',
    source: {
      key: 'fixture-run',
      path: '/tmp/fixture-run',
      run_id: 'run-001',
      mode: 'legacy',
    },
    source_path: '/tmp/fixture-run',
    created_at: '2026-09-14T00:00:00.000Z',
    finished_at: '2026-09-14T00:01:00.000Z',
    status: options.status ?? 'completed',
    request_sha256: 'a'.repeat(64),
    checks: options.checks ?? [
      execution('completed', {
        schema_version: 1,
        invocation_id: 'invocation-001',
        check_id: 'check-001',
        criteria,
        usage: { value: tokenUsage, complete: false },
      }),
    ],
    criteria,
    summary: gradeSummary(criteria),
    error: options.status === 'refused' ? 'source refused' : null,
  };
}

function preparedGrade(connections: Record<string, unknown>): unknown {
  return {
    allocation: {
      gradeId: 'grade-001',
      gradeDir: '/tmp/grade-001',
      sourcePath: '/tmp/fixture-run',
    },
    input: {
      source: {
        key: 'fixture-run',
        path: '/tmp/fixture-run',
        run_id: 'run-001',
        mode: 'legacy',
      },
      root: '/tmp/evidence',
      sha256: 'a'.repeat(64),
      files: [],
      completion: 'completed',
      checks: [],
      limitations: [],
      provenance: {},
    },
    rubric: {
      sha256: 'b'.repeat(64),
      raw: 'retained rubric',
      card_id: 'card-001',
      title: 'Fixture rubric',
      description: '',
      criteria: [{ criterion_id: 'criterion-001', text: 'Review it' }],
    },
    recipe: {
      schema_version: 1,
      name: 'fixture-recipe',
      rubric: 'retained',
      checks: [
        {
          id: 'check-001',
          checker: 'gauntlet-assess',
          criteria: ['criterion-001'],
          timeout_seconds: 30,
        },
      ],
    },
    recipePath: null,
    recipeBytes: 'schema_version: 1\n',
    implementations: [],
    connections,
  };
}

test('criterion summaries preserve a supported failure and mark empty input indeterminate', () => {
  expect(gradeSummary([row, unavailable])).toBe('fail');
  expect(gradeSummary([])).toBe('indeterminate');
  expect(gradeSummary([passRow])).toBe('pass');
  expect(gradeSummary([passRow, unavailable])).toBe('indeterminate');
});

test('criterion result schema requires evidence for pass and fail and an explanation for unavailable verdicts', () => {
  expect(CriterionResultSchema.parse(row)).toEqual(row);
  expect(CriterionResultSchema.parse(unavailable)).toEqual(unavailable);
  expect(() =>
    CriterionResultSchema.parse({ ...row, observation: '' }),
  ).toThrow();
  expect(() => CriterionResultSchema.parse({ ...row, evidence: [] })).toThrow();
  expect(() =>
    CriterionResultSchema.parse({ ...unavailable, limitations: '' }),
  ).toThrow();
});

test('contract paths and digests reject traversal, absolute paths, and malformed hashes', () => {
  expect(EvidenceRefSchema.safeParse(inputEvidence).success).toBe(true);
  for (const path of [
    '../secret.txt',
    'output/../secret.txt',
    '/tmp/secret.txt',
    '',
  ]) {
    expect(EvidenceRefSchema.safeParse({ kind: 'input', path }).success).toBe(
      false,
    );
  }
  expect(
    EvidenceFileSchema.safeParse({
      path: 'output/review.txt',
      size: 12,
      sha256: 'b'.repeat(64),
    }).success,
  ).toBe(true);
  expect(
    EvidenceFileSchema.safeParse({
      path: 'output/review.txt',
      size: 12,
      sha256: 'B'.repeat(64),
    }).success,
  ).toBe(false);
});

test('checker input and result schemas reject unknown versions and malformed optional values', () => {
  expect(
    CheckerInputSchema.safeParse({
      schema_version: 1,
      invocation_id: 'invocation-001',
      check_id: 'check-001',
      evidence_root: '/tmp/evidence',
      inventory: [],
      rubric_sha256: 'c'.repeat(64),
      criteria: [{ criterion_id: 'criterion-001', text: 'Review it' }],
      config: {},
      connection: null,
      deadline_at_ms: 1_000,
    }).success,
  ).toBe(true);
  expect(
    CheckerInputSchema.safeParse({
      schema_version: 2,
      invocation_id: 'invocation-001',
      check_id: 'check-001',
      evidence_root: '/tmp/evidence',
      inventory: [],
      rubric_sha256: 'c'.repeat(64),
      criteria: [{ criterion_id: 'criterion-001', text: 'Review it' }],
      config: {},
      connection: null,
      deadline_at_ms: 1_000,
    }).success,
  ).toBe(false);
  expect(
    CheckerResultSchema.safeParse({
      schema_version: 1,
      invocation_id: 'invocation-001',
      check_id: 'check-001',
      criteria: [row],
      score: 1.1,
    }).success,
  ).toBe(false);
  expect(
    CheckerResultSchema.safeParse({
      schema_version: 1,
      invocation_id: 'invocation-001',
      check_id: 'check-001',
      criteria: [row],
      metrics: { confidence: Number.POSITIVE_INFINITY },
    }).success,
  ).toBe(false);
  expect(() =>
    CheckerResultSchema.parse({
      schema_version: 99,
      invocation_id: 'invocation-001',
      check_id: 'check-001',
      criteria: [row],
    }),
  ).toThrow();
});

test('prepared grades freeze exactly one nullable connection entry per recipe check', () => {
  expect(
    PreparedGradeSchema.safeParse(preparedGrade({ 'check-001': null })).success,
  ).toBe(true);
  expect(PreparedGradeSchema.safeParse(preparedGrade({})).success).toBe(false);
  expect(
    PreparedGradeSchema.safeParse(
      preparedGrade({ 'check-001': null, extra: null }),
    ).success,
  ).toBe(false);
  expect(
    PreparedGradeSchema.safeParse(preparedGrade({ 'check-002': null })).success,
  ).toBe(false);
  expect(
    PreparedGradeSchema.safeParse(
      preparedGrade({
        'check-001': { model: 'fixture', api: 'openai-chat', endpoint: null },
      }),
    ).success,
  ).toBe(true);
});

test('grade records round-trip and exit precedence keeps unavailable checks visible', () => {
  const failing = grade([row]);
  const passing = grade([passRow]);
  expect(GradeRecordSchema.parse(failing)).toEqual(failing);
  expect(gradingExitCode([passing])).toBe(0);
  expect(gradingExitCode([failing])).toBe(1);
  expect(
    gradingExitCode([
      failing,
      grade([unavailable], {
        checks: [execution('timed_out', null)],
      }),
    ]),
  ).toBe(2);
  expect(gradingExitCode([grade([row, unavailable])])).toBe(2);
  expect(gradingExitCode([grade([passRow])])).toBe(0);
  expect(gradingExitCode([])).toBe(2);
  expect(gradingExitCode([grade([], { status: 'refused', checks: [] })])).toBe(
    2,
  );
});
