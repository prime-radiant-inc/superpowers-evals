import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  delimiter,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { z } from 'zod';
import {
  classifyBillingExhaustion,
  gauntletEventStreamTextsFromText,
} from '../campaign/sensors.ts';
import {
  type GauntletRoleRecord,
  GauntletRoleRecordSchema,
} from '../contracts/conversation.ts';
import {
  type CheckerExecution,
  type CheckerInput,
  type CheckerResult,
  type Criterion,
  type EvidenceFile,
  RelativePathSchema,
  type Rubric,
} from '../contracts/grading.ts';
import {
  type GauntletLayer,
  GauntletLayerSchema,
} from '../contracts/verdict.ts';
import { readAssessmentCompletion } from '../runner/assessment-completion.ts';
import {
  invokeGauntletRole,
  type RoleProcessArgs,
  RoleProcessError,
  type RoleRecordStore,
} from '../runner/gauntlet-role.ts';
import { type CheckContext, validateCheckerResult } from './executable.ts';
import { inventoryFiles } from './files.ts';
import {
  type AssessmentAccountingResult,
  readAssessmentAccounting,
} from './gauntlet-accounting.ts';
import { type OwnedProcessResult, runOwnedProcess } from './process.ts';
import { parseRubric, splitRubric } from './rubric.ts';
import { assertCheckerInput } from './validate.ts';

export type { RoleRecordStore } from '../runner/gauntlet-role.ts';

/** Runtime-only reasons that authorize stopping later grading work. */
export type GradingStopCause =
  | 'cancelled'
  | 'evidence_mutation'
  | 'cleanup_failed'
  | 'authentication'
  | 'billing'
  | 'ownership';

export type GauntletCheckExecution = CheckerExecution & {
  gauntlet: GauntletLayer | null;
  role: ReturnType<RoleRecordStore['read']>;
  accounting: AssessmentAccountingResult;
  /** Never persisted in the public checker execution record. */
  stopCause?: GradingStopCause;
};

const RUN_ID_RE = /^[A-Za-z0-9-]+_\d{8}T\d{6}Z_[a-z0-9]{4}$/;
const CARD_ID_RE = /^[A-Za-z0-9-]+$/;
const NonBlankStringSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);

const ContractSchema = z
  .object({
    schema_version: z.literal(1),
    structured_criteria: z.literal(true),
  })
  .strict();

/** A contract probe failed after launch; cleanup is an owned-process fact. */
export class AssessmentContractProbeError extends Error {
  readonly cleanup_complete: boolean;

  constructor(message: string, cleanupComplete: boolean) {
    super(message);
    this.name = 'AssessmentContractProbeError';
    this.cleanup_complete = cleanupComplete;
  }
}

/** The structured fields retained by the reviewed Gauntlet assessor. */
export const AssessmentCriterionSchema = z
  .object({
    criterion: NonBlankStringSchema,
    verdict: z.enum(['pass', 'fail', 'unclear']),
    // Kept for the compatibility GauntletLayer. It is intentionally treated as
    // opaque text by the retained-grading adapter.
    evidence: NonBlankStringSchema,
    observation: NonBlankStringSchema,
    basis: NonBlankStringSchema,
    limitations: NonBlankStringSchema,
    references: z.array(NonBlankStringSchema).min(1),
  })
  .strict();

const AssessmentEvidenceSchema = z
  .object({
    screenshots: z.array(z.string()),
    log: z.string(),
    video: z.string().optional(),
    artifacts: z.array(z.string()).optional(),
    captures: z.array(z.string()).optional(),
  })
  .strict();

const AssessmentUsageSchema = z
  .object({
    inputTokens: z.number().finite().nonnegative(),
    outputTokens: z.number().finite().nonnegative(),
    cacheCreationInputTokens: z.number().finite().nonnegative().optional(),
    cacheReadInputTokens: z.number().finite().nonnegative().optional(),
    turns: z.number().int().positive(),
  })
  .strict();

const AssessmentConfigSchema = z
  .object({
    target: z.string(),
    model: z.string(),
    adapter: z.enum(['web', 'cli', 'tui']),
    chrome: z.string().optional(),
    budgetMs: z.number().finite(),
    viewport: z
      .object({ width: z.number().finite(), height: z.number().finite() })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Strict wire validation for an accepted assessment. Metadata fields mirror
 * the producer's versioned result shape so additive producer output cannot
 * silently become part of the retained protocol.
 */
export const AssessmentResultSchema = z
  .object({
    schemaVersion: z.literal(5),
    runId: z.string().regex(RUN_ID_RE),
    scenario: z.string().min(1),
    status: z.enum(['pass', 'fail', 'investigate']),
    summary: z.string(),
    reasoning: z.string(),
    observations: z.array(z.unknown()).optional(),
    criteria: z.array(AssessmentCriterionSchema).min(1),
    evidence: AssessmentEvidenceSchema.optional(),
    duration_ms: z.number().finite(),
    usage: AssessmentUsageSchema.optional(),
    config: AssessmentConfigSchema.optional(),
    runSet: z.unknown().optional(),
    repair: z
      .object({
        source: z.literal('reasoning-markup'),
        wrapper: z.union([
          z.literal('<criteria>'),
          z.literal('<parameter name="criteria">'),
        ]),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AssessmentResult = z.infer<typeof AssessmentResultSchema>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function durationMilliseconds(value: string): number | null {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value);
  if (match === null) return null;
  const amount = Number(match[1]);
  const multiplier =
    match[2] === 'ms'
      ? 1
      : match[2] === 's'
        ? 1000
        : match[2] === 'm'
          ? 60_000
          : match[2] === 'h'
            ? 3_600_000
            : 1000;
  const milliseconds = amount * multiplier;
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

function cleanupCompleteFact(error: unknown): boolean | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'cleanup_complete' in error &&
    typeof error.cleanup_complete === 'boolean'
  ) {
    return error.cleanup_complete;
  }
  return undefined;
}

function providerFreeEnvironment(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    // Keep ordinary execution settings such as PATH/HOME while removing both
    // known provider keys and future credential-shaped names.
    if (
      /(?:API[_-]?KEY|AUTH(?:ORIZATION)?|ACCESS[_-]?TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(
        key,
      )
    ) {
      continue;
    }
    safe[key] = value;
  }
  return safe;
}

function pathSelector(binary: string): boolean {
  return isAbsolute(binary) || binary.includes('/') || binary.includes('\\');
}

function executableTarget(candidate: string): string | null {
  let target: string;
  try {
    target = realpathSync(candidate);
  } catch {
    return null;
  }
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile() || (stat.mode & 0o111) === 0) {
    return null;
  }
  return target;
}

/** Resolve the launcher once through the caller's explicit runtime PATH. */
export function resolveGauntletLauncher(
  binary: string,
  env: Readonly<Record<string, string>>,
  cwd = process.cwd(),
): string {
  if (binary.length === 0) throw new Error('Gauntlet launcher is empty');
  if (pathSelector(binary)) {
    const selected = executableTarget(resolve(cwd, binary));
    if (selected !== null) return selected;
    throw new Error(`Gauntlet launcher '${binary}' is not executable`);
  }
  const pathValue = env['PATH'];
  if (pathValue === undefined)
    throw new Error('Gauntlet launcher requires an explicit PATH');
  for (const entry of pathValue.split(delimiter)) {
    const directory =
      entry === ''
        ? resolve(cwd)
        : isAbsolute(entry)
          ? entry
          : resolve(cwd, entry);
    const candidate = resolve(directory, binary);
    const selected = executableTarget(candidate);
    if (selected !== null) return selected;
  }
  throw new Error(`Gauntlet launcher '${binary}' was not found on PATH`);
}

/**
 * Verify the producer's offline structured-result protocol. This command is
 * deliberately run before any assess invocation and receives no provider
 * credentials, even when the caller's projected environment contains them.
 */
export async function requireAssessmentContract(
  binary: string,
  env: Readonly<Record<string, string>>,
  cwd = process.cwd(),
): Promise<void> {
  const launcher = resolveGauntletLauncher(binary, env, cwd);
  const scratch = mkdtempSync(join(tmpdir(), 'quorum-assessment-contract-'));
  const stdoutPath = join(scratch, 'stdout.log');
  const stderrPath = join(scratch, 'stderr.log');
  let result: OwnedProcessResult;
  let stdout = '';
  let stderr = '';
  let operationError: unknown;
  let operationFailed = false;
  try {
    result = await runOwnedProcess({
      executable: launcher,
      argv: ['assess-contract'],
      cwd,
      env: providerFreeEnvironment(env),
      stdoutPath,
      stderrPath,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
    });

    let diagnosticsError: unknown;
    let diagnosticsFailed = false;
    try {
      stdout = readFileSync(stdoutPath, 'utf8');
      stderr = readFileSync(stderrPath, 'utf8');
    } catch (error: unknown) {
      diagnosticsFailed = true;
      diagnosticsError = error;
    }
    if (!result.cleanup_complete) {
      throw new AssessmentContractProbeError(
        `Gauntlet assessment contract probe cleanup did not complete${diagnosticsFailed ? `; diagnostics unavailable: ${message(diagnosticsError)}` : ''}`,
        false,
      );
    }
    if (diagnosticsFailed) throw diagnosticsError;
    if (result.stop !== null) {
      throw new AssessmentContractProbeError(
        `Gauntlet assessment contract probe ${result.stop}`,
        true,
      );
    }
    if (result.signal !== null || result.code !== 0) {
      throw new Error(
        `Gauntlet assessment contract probe exited with ${result.signal ?? `code ${result.code}`}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(stdout.trim());
    } catch (error: unknown) {
      throw new Error(
        `Gauntlet assessment contract output is not JSON: ${message(error)}`,
      );
    }
    try {
      ContractSchema.parse(value);
    } catch (error: unknown) {
      throw new Error(
        `Gauntlet assessment contract is unsupported: ${message(error)}`,
      );
    }
  } catch (error: unknown) {
    operationFailed = true;
    operationError = error;
  }

  let scratchError: unknown;
  let scratchFailed = false;
  try {
    // Diagnostics are only a bounded probe transport; producer evidence starts
    // at the later assess invocation and remains under its allocated output.
    rmSync(scratch, { recursive: true, force: true });
  } catch (error: unknown) {
    scratchFailed = true;
    scratchError = error;
  }
  if (operationFailed) {
    if (scratchFailed && cleanupCompleteFact(operationError) === false) {
      throw new AssessmentContractProbeError(
        `${message(operationError)}; probe scratch cleanup failed: ${message(scratchError)}`,
        false,
      );
    }
    throw operationError;
  }
  if (scratchFailed) throw scratchError;
}

function verifyImplementation(
  launcher: string,
  expected: CheckContext['expectedImplementation'],
  cwd: string,
): void {
  const selected = resolve(launcher);
  const stat = lstatSync(selected, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Gauntlet executable is not a regular file: ${selected}`);
  }
  if ((stat.mode & 0o111) === 0) {
    throw new Error(`Gauntlet executable is not executable: ${selected}`);
  }
  if (expected === undefined) return;
  if (resolve(cwd, expected.path) !== selected) {
    throw new Error(
      'Gauntlet executable does not match frozen implementation path',
    );
  }
  if (!/^[a-f0-9]{64}$/.test(expected.sha256)) {
    throw new Error('frozen Gauntlet implementation hash is invalid');
  }
  const actual = createHash('sha256')
    .update(readFileSync(selected))
    .digest('hex');
  if (actual !== expected.sha256) {
    throw new Error(
      'Gauntlet executable does not match frozen implementation digest',
    );
  }
}

function runIdFor(cardId: string): string {
  if (!CARD_ID_RE.test(cardId)) {
    throw new Error(
      'Gauntlet assessment card IDs must contain only letters, numbers, and hyphens',
    );
  }
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `${cardId}_${timestamp}_${randomUUID().replace(/-/g, '').slice(0, 4)}`;
}

function storedPath(root: string, target: string): string {
  const path = relative(resolve(root), resolve(target)).split(sep).join('/');
  RelativePathSchema.parse(path);
  return path;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function writePrivateJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
}

function ownRoleStore(path: string): RoleRecordStore {
  return {
    read: () => {
      const value = readJson(path);
      // Importing the schema here would create a second disk-boundary parser;
      // invokeGauntletRole validates the same record before every write.
      return value as ReturnType<RoleRecordStore['read']>;
    },
    write: (record) => writePrivateJson(path, record),
  };
}

function emptyAccounting(): AssessmentAccountingResult {
  return {
    usage: { value: null, complete: false },
    reconciliation: null,
    knownUsagePath: null,
    error: null,
  };
}

function roleStatus(
  role: ReturnType<RoleRecordStore['read']>,
): CheckerExecution['status'] | null {
  if (role.stop_cause === 'cancelled') return 'cancelled';
  if (role.stop_cause === 'timed_out') return 'timed_out';
  return null;
}

function providerErrorType(text: string): string | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    (value as Record<string, unknown>)['type'] !== 'error'
  ) {
    return null;
  }
  const error = (value as Record<string, unknown>)['error'];
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return null;
  }
  const type = (error as Record<string, unknown>)['type'];
  return typeof type === 'string' ? type : null;
}

function supportedProviderRoute(
  connection: CheckerInput['connection'],
): boolean {
  if (connection === null) return false;
  if (connection.api === 'anthropic') return true;
  return (
    connection.api === 'mantle' &&
    connection.endpoint !== null &&
    /^https:\/\/bedrock-mantle\.[A-Za-z0-9-]+\.api\.aws\/anthropic$/.test(
      connection.endpoint,
    )
  );
}

/** Classify only a settled provider-shaped Gauntlet run_error. Diagnostics
 * from custom checkers and free-form stderr never enter this function. */
function providerStopCause(
  outputDir: string,
  connection: CheckerInput['connection'],
):
  | Exclude<
      GradingStopCause,
      'cancelled' | 'evidence_mutation' | 'cleanup_failed'
    >
  | undefined {
  if (!supportedProviderRoute(connection)) return undefined;
  if (connection === null) return undefined;
  let raw: string;
  try {
    raw = readFileSync(join(outputDir, 'run.jsonl'), 'utf8');
  } catch {
    return undefined;
  }
  for (const event of gauntletEventStreamTextsFromText(raw)) {
    const type = providerErrorType(event.text);
    if (type === 'authentication_error') return 'authentication';
    if (type === 'ownership_error') return 'ownership';
    const billing = classifyBillingExhaustion({
      api: 'anthropic',
      ...(connection.endpoint === null
        ? {}
        : { base_url: connection.endpoint }),
      source: event.source,
      text: event.text,
    });
    if (billing !== null) return 'billing';
  }
  return undefined;
}

function execution(
  checkId: string,
  role: ReturnType<RoleRecordStore['read']>,
  accounting: AssessmentAccountingResult,
  status: CheckerExecution['status'],
  fields: {
    result?: CheckerResult | null;
    gauntlet?: GauntletLayer | null;
    artifacts?: EvidenceFile[];
    error?: string | null;
    cleanupComplete?: boolean;
    stopCause?: GradingStopCause;
  } = {},
): GauntletCheckExecution {
  return {
    check_id: checkId,
    status,
    result: status === 'completed' ? (fields.result ?? null) : null,
    usage: accounting.usage,
    accounting_source: role.started_at === null ? 'none' : 'gauntlet-journal',
    artifacts: fields.artifacts ?? [],
    error: fields.error ?? null,
    cleanup_complete: fields.cleanupComplete ?? true,
    gauntlet: fields.gauntlet ?? null,
    role,
    accounting,
    ...(fields.stopCause === undefined ? {} : { stopCause: fields.stopCause }),
  };
}

function assignedCriteria(rubric: Rubric, input: CheckerInput): Criterion[] {
  if (input.rubric_sha256 !== rubric.sha256) {
    throw new Error('Gauntlet rubric digest does not match checker input');
  }
  const source = parseRubric(rubric.raw);
  if (source.sha256 !== rubric.sha256) {
    throw new Error('Gauntlet rubric raw bytes do not match its digest');
  }
  const sourceById = new Map(
    source.criteria.map((criterion) => [criterion.criterion_id, criterion]),
  );
  const selected: Criterion[] = [];
  const seen = new Set<string>();
  for (const criterion of input.criteria) {
    if (seen.has(criterion.criterion_id)) {
      throw new Error(
        `duplicate Gauntlet criterion assignment: ${criterion.criterion_id}`,
      );
    }
    seen.add(criterion.criterion_id);
    const original = sourceById.get(criterion.criterion_id);
    if (original === undefined || original.text !== criterion.text) {
      throw new Error(
        `Gauntlet criterion assignment does not match rubric: ${criterion.criterion_id}`,
      );
    }
    selected.push(original);
  }
  if (selected.length === 0)
    throw new Error('Gauntlet assessment requires criteria');
  const selectedIds = selected.map((criterion) => criterion.criterion_id);
  const originalOrder = source.criteria
    .filter((criterion) => seen.has(criterion.criterion_id))
    .map((criterion) => criterion.criterion_id);
  if (selectedIds.some((id, index) => id !== originalOrder[index])) {
    throw new Error(
      'Gauntlet criterion assignment must preserve original order',
    );
  }
  return selected;
}

function renderAssignedRubric(
  rubric: Rubric,
  assigned: readonly Criterion[],
): { raw: string; reparsed: Rubric } {
  const source = parseRubric(rubric.raw);
  const isFull =
    assigned.length === source.criteria.length &&
    assigned.every(
      (criterion, index) =>
        criterion.criterion_id === source.criteria[index]?.criterion_id,
    );
  const raw = isFull
    ? source.raw
    : splitRubric(
        source,
        assigned.map((criterion) => criterion.criterion_id),
      );
  const reparsed = parseRubric(raw);
  if (reparsed.card_id !== source.card_id) {
    throw new Error('Gauntlet rubric card identity changed while rendering');
  }
  if (
    reparsed.criteria.length !== assigned.length ||
    reparsed.criteria.some(
      (criterion, index) => criterion.text !== assigned[index]?.text,
    )
  ) {
    throw new Error('Gauntlet rendered rubric changed criterion text or order');
  }
  return { raw, reparsed };
}

function outputAllocation(
  checkDir: string,
  cardId: string,
  requested: string | undefined,
  initialRoleOutDir?: string,
): { outputDir: string; runId: string; outDir: string } {
  const requestedPath =
    requested === undefined ? undefined : resolve(requested);
  let runId =
    requestedPath !== undefined && RUN_ID_RE.test(basename(requestedPath))
      ? basename(requestedPath)
      : runIdFor(cardId);
  if (runId.split('_')[0] !== cardId) {
    throw new Error('Gauntlet output run ID does not match rubric card ID');
  }
  const outputDir =
    requestedPath === undefined
      ? join(resolve(checkDir), 'gauntlet-agent', 'results', runId)
      : RUN_ID_RE.test(basename(requestedPath))
        ? requestedPath
        : join(requestedPath, runId);
  const outDir =
    initialRoleOutDir === undefined
      ? storedPath(checkDir, outputDir)
      : initialOutputPath(outputDir, runId, initialRoleOutDir);
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  if (readdirSync(outputDir).length > 0) {
    // A supplied run ID is caller-owned and may be retried only with a fresh
    // directory; never let a regrade overwrite a prior producer transcript.
    if (requestedPath !== undefined) {
      throw new Error('Gauntlet assessment output directory is not empty');
    }
    runId = runIdFor(cardId);
    const freshOutputDir = join(
      resolve(checkDir),
      'gauntlet-agent',
      'results',
      runId,
    );
    mkdirSync(freshOutputDir, { recursive: true, mode: 0o700 });
    return {
      outputDir: freshOutputDir,
      runId,
      outDir: storedPath(checkDir, freshOutputDir),
    };
  }
  return { outputDir, runId, outDir };
}

/**
 * The normal conversation runner allocates its assessment output below the
 * private run directory before the grading service allocates its own check
 * directory. Keep that original role-relative path in the role store while
 * allowing the private initial compatibility call to write to the already
 * selected absolute output directory. This path is only reachable through
 * the explicit initial-run hook; retained regrades continue through
 * `storedPath`, which requires check-directory containment.
 */
function initialOutputPath(
  outputDir: string,
  runId: string,
  roleOutDir: string,
): string {
  const normalized = RelativePathSchema.parse(roleOutDir);
  if (basename(normalized) !== runId) {
    throw new Error(
      'initial Gauntlet role output does not match its allocated run ID',
    );
  }
  const outputParts = resolve(outputDir).split(sep).filter(Boolean);
  const roleParts = normalized.split('/');
  if (
    outputParts.length < roleParts.length ||
    roleParts.some(
      (part, index) =>
        outputParts[outputParts.length - roleParts.length + index] !== part,
    )
  ) {
    throw new Error(
      'initial Gauntlet output does not match the original role-relative path',
    );
  }
  return normalized;
}

function artifactsFor(outputDir: string): EvidenceFile[] {
  try {
    return inventoryFiles(outputDir);
  } catch {
    return [];
  }
}

function expectedAssessmentStatus(
  criteria: readonly AssessmentResult['criteria'][number][],
): AssessmentResult['status'] {
  if (criteria.some((criterion) => criterion.verdict === 'fail')) return 'fail';
  return criteria.every((criterion) => criterion.verdict === 'pass')
    ? 'pass'
    : 'investigate';
}

function asCompatibilityLayer(
  raw: AssessmentResult,
  processExit: GauntletLayer['process_exit'],
): GauntletLayer {
  return GauntletLayerSchema.parse({
    status: raw.status,
    summary: raw.summary,
    reasoning: raw.reasoning,
    run_id: raw.runId,
    ...(processExit === undefined ? {} : { process_exit: processExit }),
    criteria: raw.criteria.map((criterion) => ({
      criterion: criterion.criterion,
      verdict: criterion.verdict,
      evidence: criterion.evidence,
    })),
  });
}

function currentRole(
  store: RoleRecordStore,
  fallback: ReturnType<RoleRecordStore['read']>,
): ReturnType<RoleRecordStore['read']> {
  try {
    return store.read();
  } catch {
    return fallback;
  }
}

/** Run one retained Gauntlet assessment as a normal checker invocation. */
export async function runGauntletCheck(args: {
  binary: string;
  rubric: Rubric;
  context: CheckContext;
  roleStore?: RoleRecordStore;
  outputDir?: string;
  /**
   * Internal private-initial-run compatibility seam. The supplied role store
   * must already contain the runner's assessment record; its `out_dir` is
   * retained verbatim while `outputDir` remains the runner-selected absolute
   * destination. Ordinary retained calls leave this unset and require output
   * containment under the check directory.
   */
  initialAllocation?: boolean;
  /** Compatibility override for the normal runner's pre-service allowance. */
  deadlineMs?: number;
  /** Compatibility override for the normal runner's exact duration spelling. */
  maxTime?: string;
  /** Compatibility override for the normal runner's report-publication grace. */
  reportGrace?: string;
  /** Observe the normal runner's parent stop while the role is owned. */
  shouldStop?: () => boolean;
  /** The service may run this provider-free probe for every selected check
   * before any checker launches. Standalone adapter callers keep the default
   * probe behavior. */
  contractProbed?: boolean;
}): Promise<GauntletCheckExecution> {
  const checkId = args.context.input.check_id;
  if (
    !args.initialAllocation &&
    (args.deadlineMs !== undefined ||
      args.maxTime !== undefined ||
      args.reportGrace !== undefined)
  ) {
    const fallback = {
      out_dir: 'assessment',
      model: 'unknown',
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>;
    return execution(checkId, fallback, emptyAccounting(), 'errored', {
      error:
        'Gauntlet compatibility overrides require the initial allocation hook',
    });
  }
  if (
    args.initialAllocation === true &&
    args.deadlineMs !== undefined &&
    args.maxTime !== undefined &&
    durationMilliseconds(args.maxTime) !== args.deadlineMs
  ) {
    const fallback = {
      out_dir: 'assessment',
      model: 'unknown',
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>;
    return execution(checkId, fallback, emptyAccounting(), 'errored', {
      error:
        'Gauntlet compatibility duration and deadline overrides must agree',
    });
  }
  let input: CheckerInput;
  try {
    input = assertCheckerInput(args.context.input);
  } catch (error: unknown) {
    const fallback = {
      out_dir: 'assessment',
      model: 'unknown',
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>;
    return execution(checkId, fallback, emptyAccounting(), 'errored', {
      error: `Gauntlet checker input is invalid: ${message(error)}`,
    });
  }

  let assigned: Criterion[];
  let rendered: { raw: string; reparsed: Rubric };
  try {
    assigned = assignedCriteria(args.rubric, input);
    rendered = renderAssignedRubric(args.rubric, assigned);
  } catch (error: unknown) {
    const fallback = {
      out_dir: 'assessment',
      model: input.connection?.model ?? 'unknown',
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>;
    return execution(checkId, fallback, emptyAccounting(), 'errored', {
      error: `Gauntlet rubric is invalid: ${message(error)}`,
    });
  }

  const checkDir = resolve(args.context.checkDir);
  mkdirSync(checkDir, { recursive: true, mode: 0o700 });
  const store =
    args.roleStore ?? ownRoleStore(join(checkDir, 'gauntlet-role.json'));
  let existingInitialRole: GauntletRoleRecord | null = null;
  if (args.initialAllocation === true) {
    if (args.roleStore === undefined || args.outputDir === undefined) {
      const fallback = {
        out_dir: 'assessment',
        model: input.connection?.model ?? 'unknown',
        started_at: null,
        finished_at: null,
        process_exit: null,
        stop_cause: null,
      } as ReturnType<RoleRecordStore['read']>;
      return execution(checkId, fallback, emptyAccounting(), 'errored', {
        error:
          'initial Gauntlet compatibility requires the existing role store and output directory',
      });
    }
    try {
      existingInitialRole = GauntletRoleRecordSchema.parse(store.read());
    } catch (error: unknown) {
      const fallback = {
        out_dir: 'assessment',
        model: input.connection?.model ?? 'unknown',
        started_at: null,
        finished_at: null,
        process_exit: null,
        stop_cause: null,
      } as ReturnType<RoleRecordStore['read']>;
      return execution(checkId, fallback, emptyAccounting(), 'errored', {
        error: `initial Gauntlet role record is invalid: ${message(error)}`,
      });
    }
  }
  let allocation: { outputDir: string; runId: string; outDir: string };
  try {
    allocation = outputAllocation(
      checkDir,
      rendered.reparsed.card_id,
      args.outputDir,
      args.initialAllocation === true
        ? existingInitialRole?.out_dir
        : undefined,
    );
  } catch (error: unknown) {
    const fallback = {
      out_dir: 'assessment',
      model: input.connection?.model ?? 'unknown',
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>;
    return execution(checkId, fallback, emptyAccounting(), 'errored', {
      error: `Gauntlet output allocation failed: ${message(error)}`,
    });
  }

  const model =
    input.connection?.model ?? existingInitialRole?.model ?? 'unknown';
  const initialRole =
    existingInitialRole ??
    ({
      out_dir: allocation.outDir,
      model,
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>);
  try {
    store.write(initialRole);
  } catch (error: unknown) {
    return execution(checkId, initialRole, emptyAccounting(), 'errored', {
      error: `Gauntlet role record could not be initialized: ${message(error)}`,
    });
  }

  const rubricPath = join(checkDir, 'rubric.md');
  const evidenceIndexPath = join(checkDir, 'evidence-index.json');
  let launcher: string;
  try {
    writeFileSync(rubricPath, rendered.raw, { mode: 0o600 });
    writePrivateJson(evidenceIndexPath, {
      files: input.inventory.map((file) => file.path),
    });
    launcher = resolveGauntletLauncher(args.binary, args.context.env, checkDir);
    verifyImplementation(
      launcher,
      args.context.expectedImplementation,
      checkDir,
    );
  } catch (error: unknown) {
    return execution(checkId, initialRole, emptyAccounting(), 'errored', {
      error: `Gauntlet checker preparation failed: ${message(error)}`,
    });
  }

  const notStarted = () =>
    execution(
      checkId,
      currentRole(store, initialRole),
      emptyAccounting(),
      'not_started',
      { error: 'Gauntlet assessment was not started' },
    );
  if (args.context.signal.aborted) return notStarted();

  let deadlineMs =
    args.deadlineMs === undefined
      ? input.deadline_at_ms - Date.now()
      : args.deadlineMs;
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 5_000) {
    return execution(
      checkId,
      currentRole(store, initialRole),
      emptyAccounting(),
      'errored',
      {
        error:
          'Gauntlet assessment allowance must be greater than five seconds',
      },
    );
  }
  const reportGraceMs =
    args.reportGrace === undefined
      ? null
      : durationMilliseconds(args.reportGrace);
  if (
    args.initialAllocation === true &&
    args.reportGrace !== undefined &&
    (reportGraceMs === null || reportGraceMs <= 0)
  ) {
    const fallback = {
      out_dir: 'assessment',
      model: 'unknown',
      started_at: null,
      finished_at: null,
      process_exit: null,
      stop_cause: null,
    } as ReturnType<RoleRecordStore['read']>;
    return execution(checkId, fallback, emptyAccounting(), 'errored', {
      error: 'Gauntlet compatibility report grace is invalid',
    });
  }

  if (args.contractProbed !== true) {
    try {
      await requireAssessmentContract(launcher, args.context.env, checkDir);
    } catch (error: unknown) {
      const cleanupComplete = cleanupCompleteFact(error) ?? true;
      return execution(
        checkId,
        currentRole(store, initialRole),
        emptyAccounting(),
        'errored',
        { error: message(error), cleanupComplete },
      );
    }
  }

  // The contract probe is asynchronous. Re-authenticate the same resolved
  // launcher immediately before the provider-backed assessment starts so a
  // replacement during the probe cannot cross the frozen implementation
  // boundary.
  try {
    verifyImplementation(
      launcher,
      args.context.expectedImplementation,
      checkDir,
    );
  } catch (error: unknown) {
    return execution(
      checkId,
      currentRole(store, initialRole),
      emptyAccounting(),
      'errored',
      {
        error: `Gauntlet launcher changed after contract probe: ${message(error)}`,
      },
    );
  }

  // The contract probe is part of a retained check's finite allowance. Recompute
  // before launching that assessor so a slow probe cannot renew the check's
  // deadline. The normal runner supplies its pre-service allowance through the
  // validated initial hook to preserve its original 120000ms ownership.
  deadlineMs =
    args.deadlineMs === undefined
      ? input.deadline_at_ms - Date.now()
      : args.deadlineMs;
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 5_000) {
    return execution(
      checkId,
      currentRole(store, initialRole),
      emptyAccounting(),
      'errored',
      {
        error:
          'Gauntlet assessment allowance was exhausted by the contract probe',
      },
    );
  }
  if (reportGraceMs !== null && deadlineMs <= reportGraceMs + 5_000) {
    return execution(
      checkId,
      currentRole(store, initialRole),
      emptyAccounting(),
      'errored',
      {
        error:
          'Gauntlet assessment allowance must exceed report grace plus five seconds',
      },
    );
  }

  let invocationError: string | null = null;
  let processCleanup = true;
  let cleanupFactSeen = false;
  let observedProcess: OwnedProcessResult | undefined;
  try {
    const roleArgs: RoleProcessArgs = {
      role: 'assessment',
      binary: launcher,
      argv: [
        'assess',
        rubricPath,
        '--evidence-root',
        input.evidence_root,
        '--evidence-index',
        evidenceIndexPath,
        '--out',
        allocation.outputDir,
        '--model',
        `agent=${model}`,
        '--max-time',
        args.maxTime ?? `${Math.ceil(deadlineMs / 1000)}s`,
        ...(args.reportGrace === undefined
          ? []
          : ['--report-grace', args.reportGrace]),
      ],
      runDir: checkDir,
      env: args.context.env,
      deadlineMs,
      shouldStop: () =>
        args.context.signal.aborted || args.shouldStop?.() === true,
      recordStore: store,
      outputDir: allocation.outputDir,
      ...(args.initialAllocation === true
        ? {
            onOwnedStart: (deadlineAtMs: number) => {
              // The owned process and CheckerInput must share one absolute
              // deadline. Only the private initial hook may observe it here;
              // retained checks keep their existing input-derived deadline.
              args.context.input.deadline_at_ms = deadlineAtMs;
              writePrivateJson(
                join(checkDir, 'input.json'),
                args.context.input,
              );
            },
          }
        : {}),
      onProcessResult: (result) => {
        observedProcess = result;
      },
    };
    if (args.context.onSpawn !== undefined)
      roleArgs.onSpawn = args.context.onSpawn;
    await invokeGauntletRole(roleArgs);
  } catch (error: unknown) {
    invocationError = message(error);
    if (
      error instanceof RoleProcessError ||
      (typeof error === 'object' &&
        error !== null &&
        'cleanup_complete' in error &&
        typeof error.cleanup_complete === 'boolean')
    ) {
      cleanupFactSeen = true;
      processCleanup = Boolean(
        (error as { cleanup_complete: boolean }).cleanup_complete,
      );
    }
    if (observedProcess !== undefined) {
      processCleanup = observedProcess.cleanup_complete;
    }
  }

  const role = currentRole(store, initialRole);
  if (observedProcess !== undefined) {
    cleanupFactSeen = true;
    processCleanup = observedProcess.cleanup_complete;
  }
  if (
    invocationError !== null &&
    observedProcess === undefined &&
    role.started_at !== null &&
    !cleanupFactSeen
  ) {
    // A started role that rejected without a typed owned-process result has no
    // basis for accepting producer files as evidence.
    processCleanup = false;
  }
  const settledProviderCause =
    invocationError !== null && processCleanup && role.stop_cause === null
      ? providerStopCause(allocation.outputDir, input.connection)
      : undefined;
  const accounting = await readAssessmentAccounting(
    allocation.outputDir,
    role.started_at !== null,
    join(checkDir, 'assessment-accounting'),
  );
  const artifacts = processCleanup ? artifactsFor(allocation.outputDir) : [];

  const stopped = roleStatus(role);
  if (stopped !== null) {
    return execution(checkId, role, accounting, stopped, {
      artifacts,
      cleanupComplete: processCleanup,
      error: invocationError,
    });
  }
  if (args.context.signal.aborted) {
    return execution(checkId, role, accounting, 'cancelled', {
      artifacts,
      cleanupComplete: processCleanup,
      error: invocationError ?? 'Gauntlet assessment was cancelled',
    });
  }
  if (!processCleanup) {
    return execution(checkId, role, accounting, 'errored', {
      cleanupComplete: false,
      error:
        invocationError ??
        'Gauntlet assessment process cleanup did not complete',
    });
  }
  if (invocationError !== null) {
    return execution(checkId, role, accounting, 'errored', {
      artifacts,
      ...(settledProviderCause === undefined
        ? {}
        : { stopCause: settledProviderCause }),
      error: invocationError,
    });
  }

  try {
    const completion = readAssessmentCompletion({
      outDir: allocation.outputDir,
      runId: allocation.runId,
    });
    if (completion.status !== 'completed') {
      const status: CheckerExecution['status'] =
        completion.status === 'cancelled'
          ? 'cancelled'
          : completion.status === 'timed_out'
            ? 'timed_out'
            : 'errored';
      return execution(checkId, role, accounting, status, {
        artifacts,
        error: completion.reason,
      });
    }
    const raw = AssessmentResultSchema.parse(
      readJson(join(allocation.outputDir, 'result.json')),
    );
    if (
      raw.runId !== allocation.runId ||
      raw.scenario !== rendered.reparsed.card_id
    ) {
      throw new Error(
        'Gauntlet assessment result identity does not match its allocation',
      );
    }
    if (raw.criteria.length !== assigned.length) {
      throw new Error(
        'Gauntlet assessment criteria row count does not match its assignment',
      );
    }
    raw.criteria.forEach((row, index) => {
      if (row.criterion !== assigned[index]?.text) {
        throw new Error(
          'Gauntlet assessment criterion text or order does not match its assignment',
        );
      }
    });
    if (raw.status !== expectedAssessmentStatus(raw.criteria)) {
      throw new Error(
        'Gauntlet assessment status contradicts its structured criteria',
      );
    }
    const processExit = role.process_exit ?? undefined;
    const expectedExit = raw.status === 'pass' ? 0 : 1;
    if (
      processExit === undefined ||
      processExit.signal !== null ||
      processExit.code !== expectedExit
    ) {
      throw new Error(
        'Gauntlet assessment process outcome contradicts its completion',
      );
    }
    const mappedCriteria = raw.criteria.map((row, index) => {
      const criterion = assigned[index];
      if (criterion === undefined) {
        throw new Error(
          'Gauntlet assessment criterion assignment is incomplete',
        );
      }
      return {
        criterion_id: criterion.criterion_id,
        verdict: row.verdict,
        observation: row.observation,
        basis: row.basis,
        limitations: row.limitations,
        evidence: row.references.map((path) => ({
          kind: 'input' as const,
          path,
        })),
      };
    });
    const result = validateCheckerResult({
      value: {
        schema_version: 1,
        invocation_id: input.invocation_id,
        check_id: input.check_id,
        criteria: mappedCriteria,
      },
      input,
      artifactRoot: allocation.outputDir,
      artifacts,
    });
    const gauntlet = asCompatibilityLayer(raw, processExit);
    return execution(checkId, role, accounting, 'completed', {
      result,
      gauntlet,
      artifacts,
      error: null,
    });
  } catch (error: unknown) {
    return execution(checkId, role, accounting, 'errored', {
      artifacts,
      error: `Gauntlet assessment result is invalid: ${message(error)}`,
    });
  }
}
