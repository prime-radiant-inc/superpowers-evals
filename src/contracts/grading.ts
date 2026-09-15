import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { type TokenUsage, TokenUsageSchema } from './economics.ts';
import type { CheckRecord } from './verdict.ts';
import { CheckRecordSchema } from './verdict.ts';

/** JSON values carried in frozen checker configuration and provenance. */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

const JsonValueSchema: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);
export const JsonSchema = JsonValueSchema;

/** Hashes bind retained bytes and are deliberately lowercase canonical hex. */
export const Sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'expected a lowercase SHA-256 digest');

/** Values used as directory names must remain one safe path component. */
export const SafeIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'expected a safe single path component',
  );

/** A stored path is relative, slash-separated and already normalized. */
export const RelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (path) => {
      if (path.includes('\\') || path.includes('\0') || isAbsolute(path)) {
        return false;
      }
      const parts = path.split('/');
      return parts.every(
        (part) => part.length > 0 && part !== '.' && part !== '..',
      );
    },
    { message: 'expected a normalized relative path' },
  );

const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((path) => isAbsolute(path) && !path.includes('\0'), {
    message: 'expected an absolute runtime path',
  });

/** Positive finite values whose magnitude is exactly representable by JS. */
export const PositiveSafeNumberSchema = z
  .number()
  .finite()
  .positive()
  .refine((value) => Math.abs(value) <= Number.MAX_SAFE_INTEGER, {
    message: 'expected a safe number',
  });

const NonNegativeSafeIntegerSchema = z.number().int().nonnegative().safe();

export const CriterionVerdictSchema = z.enum([
  'pass',
  'fail',
  'unclear',
  'not_assessed',
]);
export type CriterionVerdict = z.infer<typeof CriterionVerdictSchema>;

export const GradeSummarySchema = z.enum(['pass', 'fail', 'indeterminate']);
export type GradeSummary = z.infer<typeof GradeSummarySchema>;

export const EvidenceFileSchema = z
  .object({
    path: RelativePathSchema,
    size: NonNegativeSafeIntegerSchema,
    sha256: Sha256Schema,
  })
  .strict();
export type EvidenceFile = z.infer<typeof EvidenceFileSchema>;

export const EvidenceRefSchema = z
  .object({
    kind: z.enum(['input', 'artifact']),
    path: RelativePathSchema,
    quote: z
      .string()
      .min(1)
      .refine((quote) => quote.trim().length > 0, {
        message: 'quote cannot be blank',
      })
      .optional(),
  })
  .strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const CriterionSchema = z
  .object({
    criterion_id: SafeIdSchema,
    text: z
      .string()
      .min(1)
      .refine((text) => text.trim().length > 0, {
        message: 'criterion text cannot be blank',
      }),
  })
  .strict();
export type Criterion = z.infer<typeof CriterionSchema>;

export const CriterionResultSchema = z
  .object({
    criterion_id: SafeIdSchema,
    verdict: CriterionVerdictSchema,
    observation: z.string(),
    basis: z.string(),
    limitations: z.string(),
    evidence: z.array(EvidenceRefSchema),
  })
  .strict()
  .superRefine((result, ctx) => {
    if (result.verdict === 'pass' || result.verdict === 'fail') {
      if (result.observation.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['observation'],
          message: 'pass and fail results require an observation',
        });
      }
      if (result.basis.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['basis'],
          message: 'pass and fail results require a basis',
        });
      }
      if (result.evidence.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['evidence'],
          message: 'pass and fail results require evidence references',
        });
      }
    } else if (
      result.observation.trim().length === 0 &&
      result.basis.trim().length === 0 &&
      result.limitations.trim().length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['limitations'],
        message: 'unclear and not_assessed results require an explanation',
      });
    }
  });
export type CriterionResult = z.infer<typeof CriterionResultSchema>;

export const CheckerUsageSchema = z
  .object({
    value: TokenUsageSchema.nullable(),
    complete: z.boolean(),
  })
  .strict();
export type CheckerUsage = z.infer<typeof CheckerUsageSchema>;

const MetricsValueSchema = z.union([z.number().finite(), z.boolean()]);

export const CheckerResultSchema = z
  .object({
    schema_version: z.literal(1),
    invocation_id: SafeIdSchema,
    check_id: SafeIdSchema,
    criteria: z.array(CriterionResultSchema).min(1),
    score: z.number().finite().min(0).max(1).optional(),
    metrics: z.record(z.string(), MetricsValueSchema).optional(),
    tags: z.array(z.string()).optional(),
    notes: z.string().optional(),
    details: JsonSchema.optional(),
    usage: CheckerUsageSchema.optional(),
  })
  .strict()
  .superRefine((result, ctx) => {
    const seen = new Set<string>();
    result.criteria.forEach((criterion, index) => {
      if (seen.has(criterion.criterion_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['criteria', index, 'criterion_id'],
          message: `duplicate criterion result: ${criterion.criterion_id}`,
        });
      }
      seen.add(criterion.criterion_id);
    });
  });
export type CheckerResult = z.infer<typeof CheckerResultSchema>;

export const RecipeCheckSchema = z
  .object({
    id: SafeIdSchema,
    checker: z.string().min(1),
    criteria: z.array(SafeIdSchema).min(1),
    timeout_seconds: PositiveSafeNumberSchema,
    credential: SafeIdSchema.optional(),
    config: z.record(z.string(), JsonSchema).optional(),
  })
  .strict();
export type RecipeCheck = z.infer<typeof RecipeCheckSchema>;

export const RecipeSchema = z
  .object({
    schema_version: z.literal(1),
    name: z
      .string()
      .min(1)
      .refine((name) => name.trim().length > 0, {
        message: 'recipe name cannot be blank',
      }),
    rubric: z.string().min(1),
    checks: z.array(RecipeCheckSchema).min(1),
  })
  .strict()
  .superRefine((recipe, ctx) => {
    const seen = new Set<string>();
    recipe.checks.forEach((check, index) => {
      if (seen.has(check.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['checks', index, 'id'],
          message: `duplicate recipe check id: ${check.id}`,
        });
      }
      seen.add(check.id);
    });
  });
export type Recipe = z.infer<typeof RecipeSchema>;

export const RubricSchema = z
  .object({
    sha256: Sha256Schema,
    raw: z.string().min(1),
    card_id: SafeIdSchema,
    title: z
      .string()
      .min(1)
      .refine((title) => title.trim().length > 0, {
        message: 'rubric title cannot be blank',
      }),
    description: z.string(),
    criteria: z.array(CriterionSchema).min(1),
  })
  .strict()
  .superRefine((rubric, ctx) => {
    const seen = new Set<string>();
    rubric.criteria.forEach((criterion, index) => {
      if (seen.has(criterion.criterion_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['criteria', index, 'criterion_id'],
          message: `duplicate rubric criterion: ${criterion.criterion_id}`,
        });
      }
      seen.add(criterion.criterion_id);
    });
  });
export type Rubric = z.infer<typeof RubricSchema>;

export const SourceRefSchema = z
  .object({
    key: z.string().min(1),
    path: z.string().min(1),
    run_id: SafeIdSchema.nullable(),
    mode: z.enum(['conversation', 'legacy']),
  })
  .strict();
export type SourceRef = z.infer<typeof SourceRefSchema>;

export const GradingInputSchema = z
  .object({
    source: SourceRefSchema,
    root: AbsolutePathSchema,
    sha256: Sha256Schema,
    files: z.array(EvidenceFileSchema),
    completion: z.enum(['completed', 'incomplete', 'unknown']),
    checks: z.array(CheckRecordSchema),
    limitations: z.array(z.string()),
    provenance: z.record(z.string(), JsonSchema),
  })
  .strict();
export type GradingInput = z.infer<typeof GradingInputSchema>;

export const ConnectionSchema = z
  .object({
    model: z.string().min(1),
    api: z.string().min(1),
    endpoint: z.string().min(1).nullable(),
  })
  .strict();
export type Connection = z.infer<typeof ConnectionSchema>;

export const CheckerInputSchema = z
  .object({
    schema_version: z.literal(1),
    invocation_id: SafeIdSchema,
    check_id: SafeIdSchema,
    evidence_root: AbsolutePathSchema,
    inventory: z.array(EvidenceFileSchema),
    rubric_sha256: Sha256Schema,
    criteria: z.array(CriterionSchema).min(1),
    config: z.record(z.string(), JsonSchema),
    connection: ConnectionSchema.nullable(),
    deadline_at_ms: PositiveSafeNumberSchema,
  })
  .strict();
export type CheckerInput = z.infer<typeof CheckerInputSchema>;

export const CheckerExecutionSchema = z
  .object({
    check_id: SafeIdSchema,
    status: z.enum([
      'completed',
      'errored',
      'timed_out',
      'cancelled',
      'not_started',
    ]),
    result: CheckerResultSchema.nullable(),
    usage: CheckerUsageSchema,
    accounting_source: z.enum(['gauntlet-journal', 'checker-reported', 'none']),
    artifacts: z.array(EvidenceFileSchema),
    error: z.string().nullable(),
    cleanup_complete: z.boolean(),
  })
  .strict()
  .superRefine((execution, ctx) => {
    if (execution.status === 'completed' && execution.result === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result'],
        message: 'completed checker execution requires a result',
      });
    }
    if (execution.status !== 'completed' && execution.result !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result'],
        message: 'an unsuccessful checker execution cannot accept a result',
      });
    }
    if (
      execution.result !== null &&
      execution.result.check_id !== execution.check_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result', 'check_id'],
        message: 'checker result must carry its execution check id',
      });
    }
  });
export type CheckerExecution = z.infer<typeof CheckerExecutionSchema>;

export const GradeRecordSchema = z
  .object({
    schema_version: z.literal(1),
    grade_id: SafeIdSchema,
    source: SourceRefSchema.nullable(),
    source_path: z.string().min(1),
    created_at: z.string().datetime({ offset: true }),
    finished_at: z.string().datetime({ offset: true }),
    status: z.enum(['completed', 'refused', 'cancelled']),
    request_sha256: Sha256Schema,
    checks: z.array(CheckerExecutionSchema),
    criteria: z.array(CriterionResultSchema),
    summary: GradeSummarySchema,
    error: z.string().nullable(),
  })
  .strict()
  .superRefine((grade, ctx) => {
    if (grade.status !== 'refused' && grade.source === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['source'],
        message: 'only a refused grade may omit source identity',
      });
    }
    if (grade.status === 'refused' && grade.error === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: 'refused grade requires an explicit error',
      });
    }
    const seen = new Set<string>();
    grade.criteria.forEach((criterion, index) => {
      if (seen.has(criterion.criterion_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['criteria', index, 'criterion_id'],
          message: `duplicate grade criterion: ${criterion.criterion_id}`,
        });
      }
      seen.add(criterion.criterion_id);
    });
    const expectedSummary =
      grade.criteria.length === 0
        ? 'indeterminate'
        : grade.criteria.some((criterion) => criterion.verdict === 'fail')
          ? 'fail'
          : grade.criteria.every((criterion) => criterion.verdict === 'pass')
            ? 'pass'
            : 'indeterminate';
    if (grade.summary !== expectedSummary) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary'],
        message: `grade summary must be ${expectedSummary} for its criteria`,
      });
    }
  });
export type GradeRecord = z.infer<typeof GradeRecordSchema>;

export const GradeAllocationSchema = z
  .object({
    gradeId: SafeIdSchema,
    gradeDir: z.string().min(1),
    sourcePath: z.string().min(1),
  })
  .strict();
export type GradeAllocation = z.infer<typeof GradeAllocationSchema>;

export const CheckerImplementationSchema = z
  .object({
    check_id: SafeIdSchema,
    kind: z.enum(['gauntlet-assess', 'executable']),
    path: z.string().min(1),
    sha256: Sha256Schema,
    source_revision: z.string().min(1).nullable(),
    runtime_version: z.string().min(1),
  })
  .strict();
export type CheckerImplementation = z.infer<typeof CheckerImplementationSchema>;

export const PreparedGradeSchema = z
  .object({
    allocation: GradeAllocationSchema,
    input: GradingInputSchema,
    rubric: RubricSchema,
    recipe: RecipeSchema,
    recipePath: z.string().min(1).nullable(),
    recipeBytes: z.string(),
    implementations: z.array(CheckerImplementationSchema),
    connections: z.record(SafeIdSchema, ConnectionSchema.nullable()),
  })
  .strict()
  .superRefine((prepared, ctx) => {
    const checkIds = prepared.recipe.checks.map((check) => check.id);
    const connectionIds = Object.keys(prepared.connections);
    if (
      connectionIds.length !== checkIds.length ||
      checkIds.some((checkId) => !(checkId in prepared.connections)) ||
      connectionIds.some((checkId) => !checkIds.includes(checkId))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['connections'],
        message:
          'prepared grade connections must match recipe check ids exactly',
      });
    }
  });
export type PreparedGrade = z.infer<typeof PreparedGradeSchema>;

export type { CheckRecord, TokenUsage };
