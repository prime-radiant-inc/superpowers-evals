import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { renderGrade } from '../cli/render-grade.ts';
import { GauntletRoleRecordSchema } from '../contracts/conversation.ts';
import type {
  CheckerExecution,
  CheckerImplementation,
  CheckerInput,
  Connection,
  Criterion,
  CriterionResult,
  GradeAllocation,
  GradeRecord,
  GradingInput,
  PreparedGrade,
  Recipe,
  RecipeCheck,
  Rubric,
  SourceRef,
} from '../contracts/grading.ts';
import {
  GradeRecordSchema,
  PreparedGradeSchema,
} from '../contracts/grading.ts';
import { loadCredentialsFile } from '../credentials/file.ts';
import { envSnapshot } from '../env.ts';
import { projectCheckerCredential } from './credentials.ts';
import { type CheckContext, runExecutableCheck } from './executable.ts';
import { assertLogicalEvidence, copyRegularFiles } from './files.ts';
import {
  type GauntletCheckExecution,
  type GradingStopCause,
  type RoleRecordStore,
  requireAssessmentContract,
  resolveGauntletLauncher,
  runGauntletCheck,
} from './gauntlet.ts';
import { prepareRetainedInput } from './input.ts';
import {
  authenticateRetainedSource,
  readAuthenticatedSourceFile,
} from './legacy-input.ts';
import {
  gradeSummary,
  loadRecipeBytes,
  parseRubric,
  validateAssignments,
} from './recipe.ts';
import {
  allocateGrade,
  assertGradeOutputDisjoint,
  freezeRefusedRequest,
  freezeRequest,
  publishGrade,
} from './store.ts';

export type GradeRuntime = {
  gauntletBin: string;
  envForCheck(check: RecipeCheck): Record<string, string>;
  connectionForCheck(check: RecipeCheck): CheckerInput['connection'];
  signal: AbortSignal;
  initialGauntlet?: {
    roleStore: RoleRecordStore;
    outputDir: string;
    /** Preserve the normal runner's pre-service assessment allowance. */
    deadlineMs?: number;
    /** Preserve the normal runner's exact Gauntlet duration spelling. */
    maxTime?: string;
    /** Observe the normal runner's parent stop while the role is owned. */
    shouldStop?: () => boolean;
  };
  /** Internal cache populated by the service's provider-free preflight. */
  assessmentContractProbes?: ReadonlyMap<
    string,
    { error: string; cleanupComplete: boolean }
  >;
  /** Runtime-only stop propagated from an earlier selected source. */
  globalStop?: GlobalStop;
  /** Internal frozen request/probe result shared by the multi-source pass. */
  admission?: PreparedAdmission;
};

export type GradingOutcome = {
  grade: GradeRecord;
  gauntlet: GauntletCheckExecution | null;
  /** Runtime-only stop authority; never serialized into GradeRecord. */
  stopCause?: GradingStopCause;
};

type PreparedRuntime = {
  prepared: PreparedGrade;
  environments: ReadonlyMap<string, Record<string, string>>;
  connections: ReadonlyMap<string, Connection | null>;
};

type ContractProbeFailure = { error: string; cleanupComplete: boolean };

type GlobalStop = { cause: GradingStopCause; error: string };

type PreparedAdmission = {
  prepared: PreparedGrade;
  requestSha: string;
  createdAt: string;
  contractFailures: ReadonlyMap<string, ContractProbeFailure>;
  globalStop?: GlobalStop;
};

type PreparationMetadata = {
  input: GradingInput | null;
  rubric: Rubric | null;
  implementations: CheckerImplementation[];
  connections: Record<string, Connection | null>;
};

class RuntimePreparationError extends Error {
  readonly metadata: PreparationMetadata;

  constructor(messageText: string, metadata: PreparationMetadata) {
    super(messageText);
    this.name = 'RuntimePreparationError';
    this.metadata = metadata;
  }
}

const SECRET_NAME =
  /(?:API[_-]?KEY|AUTH(?:ORIZATION)?|ACCESS[_-]?TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

// Checkers need the ordinary runtime and network settings, but they must not
// inherit the operator's provider bundle. Credential projection adds only the
// selected checker secret after this base is assembled.
const CHECK_ENV_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'TMUX_TMPDIR',
  'BUN_INSTALL',
  'NODE_PATH',
] as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function now(): string {
  return new Date().toISOString();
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

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeBaseEnvironment(): Record<string, string> {
  const source = envSnapshot();
  const out: Record<string, string> = {};
  for (const name of CHECK_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined && !SECRET_NAME.test(name)) out[name] = value;
  }
  return out;
}

function executableIdentity(path: string): CheckerImplementation {
  const absolute = resolve(path);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (stat === undefined)
    throw new Error(`checker executable is missing: ${absolute}`);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`checker executable must be a regular file: ${absolute}`);
  }
  if ((stat.mode & 0o111) === 0) {
    throw new Error(`checker executable is not executable: ${absolute}`);
  }
  // Keep the selected mode stable when a fixture is created with a permissive
  // umask. The checker adapter verifies the actual mode again at launch.
  return {
    check_id: '',
    kind: 'executable',
    path: absolute,
    sha256: sha256(readFileSync(absolute)),
    source_revision: null,
    runtime_version: Bun.version,
  };
}

function implementationFor(
  check: RecipeCheck,
  binary: string,
  env: Readonly<Record<string, string>>,
): CheckerImplementation {
  if (check.checker === 'gauntlet-assess') {
    const launcher = resolveGauntletLauncher(binary, env, process.cwd());
    return {
      check_id: check.id,
      kind: 'gauntlet-assess',
      path: launcher,
      sha256: sha256(readFileSync(launcher)),
      source_revision: null,
      runtime_version: Bun.version,
    };
  }
  return { ...executableIdentity(check.checker), check_id: check.id };
}

function sourceRefFromInput(
  input: GradingInput,
  sourcePath: string,
): SourceRef {
  return {
    ...input.source,
    key: sourcePath,
    path: sourcePath,
  };
}

function criterionTable(rubric: Rubric, ids: readonly string[]): Criterion[] {
  const byId = new Map(
    rubric.criteria.map((criterion) => [criterion.criterion_id, criterion]),
  );
  return ids.map((id) => {
    const criterion = byId.get(id);
    if (criterion === undefined)
      throw new Error(`unknown rubric criterion: ${id}`);
    return criterion;
  });
}

function sameConnection(
  left: Connection | null | undefined,
  right: Connection | null,
): boolean {
  if (left === null || left === undefined || right === null) {
    return left === right || (left === undefined && right === null);
  }
  return (
    left.model === right.model &&
    left.api === right.api &&
    left.endpoint === right.endpoint
  );
}

function executionError(
  checkId: string,
  error: string,
  status: CheckerExecution['status'] = 'errored',
  cleanupComplete = true,
): CheckerExecution {
  return {
    check_id: checkId,
    status,
    result: null,
    usage: { value: null, complete: false },
    accounting_source: 'none',
    artifacts: [],
    error,
    cleanup_complete: cleanupComplete,
  };
}

function missingRows(
  assigned: readonly Criterion[],
  execution: CheckerExecution,
): CriterionResult[] {
  return assigned.map((criterion) => ({
    criterion_id: criterion.criterion_id,
    verdict: 'not_assessed',
    observation: '',
    basis: '',
    limitations: execution.error ?? execution.status,
    evidence: [],
  }));
}

function rowsForExecution(
  assigned: readonly Criterion[],
  execution: CheckerExecution,
): CriterionResult[] {
  const fallback = missingRows(assigned, execution);
  if (execution.result === null) return fallback;
  const byId = new Map(
    execution.result.criteria.map((row) => [row.criterion_id, row]),
  );
  return assigned.map((criterion, index) => {
    const row = byId.get(criterion.criterion_id);
    if (row !== undefined) return row;
    const fallbackRow = fallback[index];
    if (fallbackRow !== undefined) return fallbackRow;
    return {
      criterion_id: criterion.criterion_id,
      verdict: 'not_assessed' as const,
      observation: '',
      basis: '',
      limitations: execution.error ?? execution.status,
      evidence: [],
    };
  });
}

function copyGauntletArtifacts(
  execution: GauntletCheckExecution,
  checkDir: string,
  sourceRootOverride?: string,
): GauntletCheckExecution {
  if (execution.artifacts.length === 0 || !execution.cleanup_complete) {
    return execution.cleanup_complete
      ? execution
      : { ...execution, artifacts: [] };
  }
  const sourceRoot =
    sourceRootOverride === undefined
      ? join(checkDir, execution.role.out_dir)
      : resolve(sourceRootOverride);
  const destinationRoot = join(checkDir, 'artifacts');
  try {
    copyRegularFiles(
      sourceRoot,
      destinationRoot,
      execution.artifacts.map((file) => file.path),
      execution.artifacts,
    );
    return execution;
  } catch (error: unknown) {
    return {
      ...execution,
      status: 'errored',
      result: null,
      artifacts: [],
      error: `Gauntlet artifacts were not accepted: ${message(error)}`,
    };
  }
}

function checkerExecution(
  execution: CheckerExecution | GauntletCheckExecution,
): CheckerExecution {
  return {
    check_id: execution.check_id,
    status: execution.status,
    result: execution.result,
    usage: execution.usage,
    accounting_source: execution.accounting_source,
    artifacts: execution.artifacts,
    error: execution.error,
    cleanup_complete: execution.cleanup_complete,
  };
}

function gradeRecord(args: {
  allocation: GradeAllocation;
  input: SourceRef | null;
  requestSha: string;
  createdAt: string;
  checks: readonly CheckerExecution[];
  criteria: readonly CriterionResult[];
  status: GradeRecord['status'];
  error: string | null;
}): GradeRecord {
  return GradeRecordSchema.parse({
    schema_version: 1,
    grade_id: args.allocation.gradeId,
    source: args.input,
    source_path: args.allocation.sourcePath,
    created_at: args.createdAt,
    finished_at: now(),
    status: args.status,
    request_sha256: args.requestSha,
    checks: args.checks,
    criteria: args.criteria,
    summary: gradeSummary(args.criteria),
    error: args.error,
  });
}

function refusal(
  allocation: GradeAllocation,
  error: string,
  metadata: {
    source?: SourceRef | null;
    input?: GradingInput | null;
    rubric?: Rubric | null;
    recipe?: Recipe | null;
    recipePath?: string | null;
    recipeBytes?: string;
    implementations?: CheckerImplementation[];
    connections?: Record<string, Connection | null>;
  } = {},
): GradeRecord {
  const requestSha = freezeRefusedRequest(allocation, { error, ...metadata });
  const grade = gradeRecord({
    allocation,
    input: metadata.source ?? metadata.input?.source ?? null,
    requestSha,
    createdAt: now(),
    checks: [],
    criteria: [],
    status: 'refused',
    error,
  });
  publishGrade(allocation, grade, renderGrade(allocation.gradeDir, grade));
  return grade;
}

function retainedRubric(runPath: string, input: GradingInput): Rubric {
  if (input.source.mode !== 'conversation') {
    throw new Error(
      "recipe rubric 'retained' requires a retained conversation rubric; provide an explicit rubric for a legacy source",
    );
  }
  // The conversation adapter authenticates and copies the evidence snapshot;
  // read the admitted source rubric through the same pinned boundary so a
  // post-authentication replacement cannot silently change the selected card.
  const source = authenticateRetainedSource(runPath);
  const bytes = readAuthenticatedSourceFile(
    source,
    'conversation-input/rubric.md',
  );
  const rubric = parseRubric(bytes.toString('utf8'));
  const admitted = input.provenance['rubric_sha256'];
  if (typeof admitted === 'string' && admitted !== rubric.sha256) {
    throw new Error(
      `retained rubric digest does not match admitted source rubric: ${admitted} != ${rubric.sha256}`,
    );
  }
  return rubric;
}

function prepareRuntime(
  allocation: GradeAllocation,
  runPath: string,
  recipe: Recipe,
  recipePath: string,
  recipeBytes: string,
  explicitRubric: Rubric | null,
  credentials: Readonly<
    Record<string, import('../contracts/credential.ts').Credential>
  >,
  baseEnv: Readonly<Record<string, string>>,
  binary: string,
): PreparedRuntime {
  let input: GradingInput | null = null;
  let rubric: Rubric | null = explicitRubric;
  const environments = new Map<string, Record<string, string>>();
  const connections = new Map<string, Connection | null>();
  const implementations: CheckerImplementation[] = [];
  try {
    input = prepareRetainedInput(runPath, allocation);
    rubric =
      recipe.rubric === 'retained'
        ? retainedRubric(runPath, input)
        : explicitRubric;
    if (rubric === null)
      throw new Error('grading recipe did not select a rubric');
    validateAssignments(recipe, rubric);

    for (const check of recipe.checks) {
      const credential =
        check.credential === undefined
          ? null
          : (credentials[check.credential] ?? null);
      if (check.credential !== undefined && credential === null) {
        throw new Error(
          `checker credential '${check.credential}' is not configured`,
        );
      }
      const projected = projectCheckerCredential({
        credential,
        checker:
          check.checker === 'gauntlet-assess'
            ? 'gauntlet-assess'
            : 'executable',
        sourceEnv: envSnapshot(),
      });
      const environment = { ...baseEnv, ...projected.env };
      environments.set(check.id, environment);
      connections.set(check.id, projected.connection);
      implementations.push(implementationFor(check, binary, environment));
    }
    const prepared = PreparedGradeSchema.parse({
      allocation,
      input,
      rubric,
      recipe,
      recipePath: resolve(recipePath),
      recipeBytes,
      implementations,
      connections: Object.fromEntries(connections),
    });
    return { prepared, environments, connections };
  } catch (error: unknown) {
    throw new RuntimePreparationError(message(error), {
      input,
      rubric,
      implementations: [...implementations],
      connections: Object.fromEntries(connections),
    });
  }
}

function recipePathValue(path: string): string {
  return resolve(path);
}

function stopSignal(signal: AbortSignal): {
  controller: AbortController;
  detach: () => void;
} {
  const controller = new AbortController();
  if (signal.aborted) controller.abort();
  const onAbort = (): void => controller.abort();
  if (!signal.aborted)
    signal.addEventListener('abort', onAbort, { once: true });
  return {
    controller,
    detach: () => signal.removeEventListener('abort', onAbort),
  };
}

function isStopExecution(execution: CheckerExecution): boolean {
  return execution.status === 'cancelled' || !execution.cleanup_complete;
}

function stopCauseForExecution(
  execution: CheckerExecution | GauntletCheckExecution,
): GradingStopCause | undefined {
  if ('stopCause' in execution && execution.stopCause !== undefined) {
    return execution.stopCause;
  }
  if (!execution.cleanup_complete) return 'cleanup_failed';
  if (execution.status === 'cancelled') return 'cancelled';
  return undefined;
}

function gradeRequiresStop(grade: GradeRecord): boolean {
  return (
    grade.status === 'cancelled' ||
    grade.checks.some((check) => !check.cleanup_complete)
  );
}

function assertInitialCompatibility(
  prepared: PreparedGrade,
  runtime: GradeRuntime,
): void {
  const sourceRoot = resolve(prepared.input.source.path);
  const relativeGrade = relative(
    sourceRoot,
    resolve(prepared.allocation.gradeDir),
  )
    .split(sep)
    .join('/');
  const expectedPrefix = 'grading/';
  const gradeName = relativeGrade.slice(expectedPrefix.length);
  if (
    !relativeGrade.startsWith(expectedPrefix) ||
    gradeName.length === 0 ||
    gradeName.includes('/')
  ) {
    throw new Error(
      'initial Gauntlet compatibility requires a private grade under the retained run',
    );
  }
  const initial = runtime.initialGauntlet;
  if (initial === undefined) return;
  const check = prepared.recipe.checks[0];
  if (check === undefined || prepared.recipe.checks.length !== 1) {
    throw new Error(
      'initial Gauntlet compatibility requires a single-check recipe',
    );
  }
  const timeoutMs = check.timeout_seconds * 1000;
  if (initial.deadlineMs !== undefined && initial.deadlineMs !== timeoutMs) {
    throw new Error(
      'initial Gauntlet deadline override must equal the frozen check timeout',
    );
  }
  if (
    initial.maxTime !== undefined &&
    durationMilliseconds(initial.maxTime) !== timeoutMs
  ) {
    throw new Error(
      'initial Gauntlet duration override must equal the frozen check timeout',
    );
  }
  const role = GauntletRoleRecordSchema.parse(initial.roleStore.read());
  const expectedOutput = resolve(join(sourceRoot, role.out_dir));
  if (resolve(initial.outputDir) !== expectedOutput) {
    throw new Error(
      'initial Gauntlet output must be the original run-relative role output',
    );
  }
  if (
    role.started_at !== null ||
    role.finished_at !== null ||
    role.process_exit !== null ||
    role.stop_cause !== null
  ) {
    throw new Error('initial Gauntlet role must be unstarted');
  }
  const gradeDir = resolve(prepared.allocation.gradeDir);
  if (
    expectedOutput === gradeDir ||
    expectedOutput.startsWith(`${gradeDir}${sep}`) ||
    gradeDir.startsWith(`${expectedOutput}${sep}`)
  ) {
    throw new Error(
      'initial Gauntlet output must remain separate from the private grade',
    );
  }
}

type ContractProbeResult = {
  failures: Map<string, ContractProbeFailure>;
};

async function probeAssessmentContracts(
  prepared: PreparedGrade,
  runtime: GradeRuntime,
): Promise<ContractProbeResult> {
  const failures = new Map<string, ContractProbeFailure>();
  const seen = new Map<string, ContractProbeFailure | null>();
  for (const check of prepared.recipe.checks) {
    const implementation = prepared.implementations.find(
      (candidate) => candidate.check_id === check.id,
    );
    if (implementation?.kind !== 'gauntlet-assess') continue;
    if (runtime.signal.aborted) break;
    let environment: Record<string, string>;
    try {
      environment = runtime.envForCheck(check);
    } catch (error: unknown) {
      failures.set(check.id, { error: message(error), cleanupComplete: true });
      continue;
    }
    const key = `${implementation.path}\0${implementation.sha256}`;
    if (seen.has(key)) {
      const failure = seen.get(key);
      if (failure !== null && failure !== undefined)
        failures.set(check.id, failure);
      continue;
    }
    try {
      await requireAssessmentContract(
        implementation.path,
        environment,
        process.cwd(),
      );
      seen.set(key, null);
    } catch (error: unknown) {
      const failure = {
        error: message(error),
        cleanupComplete:
          typeof error === 'object' &&
          error !== null &&
          'cleanup_complete' in error &&
          typeof error.cleanup_complete === 'boolean'
            ? error.cleanup_complete
            : true,
      };
      seen.set(key, failure);
      failures.set(check.id, failure);
      if (!failure.cleanupComplete) break;
    }
  }
  return { failures };
}

function freezePreparedGrade(
  prepared: PreparedGrade,
  runtime: GradeRuntime,
): Omit<PreparedAdmission, 'contractFailures' | 'globalStop'> {
  const frozen = PreparedGradeSchema.parse(prepared);
  validateAssignments(frozen.recipe, frozen.rubric);
  if (runtime.initialGauntlet !== undefined) {
    if (frozen.recipe.checks.length !== 1) {
      throw new Error(
        'initial Gauntlet compatibility requires a single-check recipe',
      );
    }
    assertInitialCompatibility(frozen, runtime);
  }
  return {
    prepared: frozen,
    requestSha: freezeRequest(frozen),
    createdAt: now(),
  };
}

async function admitPreparedGrade(
  prepared: PreparedGrade,
  runtime: GradeRuntime,
): Promise<PreparedAdmission> {
  const frozen = freezePreparedGrade(prepared, runtime);
  const contractFailures =
    runtime.assessmentContractProbes === undefined
      ? (await probeAssessmentContracts(frozen.prepared, runtime)).failures
      : new Map(runtime.assessmentContractProbes);
  const cleanupFailure = [...contractFailures.values()].find(
    (failure) => !failure.cleanupComplete,
  );
  return {
    ...frozen,
    contractFailures,
    ...(cleanupFailure === undefined
      ? {}
      : {
          globalStop: {
            cause: 'cleanup_failed' as const,
            error: cleanupFailure.error,
          },
        }),
  };
}

/** Execute one frozen grade in recipe order and publish one immutable record. */
export async function runPreparedGrade(
  prepared: PreparedGrade,
  runtime: GradeRuntime,
): Promise<GradingOutcome> {
  const admission =
    runtime.admission ?? (await admitPreparedGrade(prepared, runtime));
  const frozen = admission.prepared;
  const requestSha = admission.requestSha;
  const createdAt = admission.createdAt;
  const executions: CheckerExecution[] = [];
  const rowsById = new Map<string, CriterionResult>();
  let compatibilityGauntlet: GauntletCheckExecution | null = null;
  const contractFailures = new Map(admission.contractFailures);
  const preflightFailure = [...contractFailures.entries()].find(
    ([, failure]) => !failure.cleanupComplete,
  );
  let pendingPreflightFailure = preflightFailure;
  const globalStop = runtime.globalStop ?? admission.globalStop;
  let stopCause: GradingStopCause | undefined = globalStop?.cause;
  let halt =
    runtime.signal.aborted ||
    globalStop !== undefined ||
    preflightFailure !== undefined;
  let globalError: string | null = runtime.signal.aborted
    ? 'grading was cancelled'
    : (globalStop?.error ?? null);
  if (preflightFailure !== undefined) {
    stopCause = stopCause ?? 'cleanup_failed';
    globalError = preflightFailure[1].error;
  }

  for (const check of frozen.recipe.checks) {
    const assigned = criterionTable(frozen.rubric, check.criteria);
    if (halt || runtime.signal.aborted) {
      const failedPreflight =
        pendingPreflightFailure?.[0] === check.id
          ? pendingPreflightFailure[1]
          : undefined;
      if (failedPreflight !== undefined) pendingPreflightFailure = undefined;
      const skipped = executionError(
        check.id,
        failedPreflight?.error ??
          globalStop?.error ??
          (runtime.signal.aborted
            ? 'grading was cancelled'
            : (globalError ??
              'grading stopped after an earlier checker failure')),
        failedPreflight !== undefined
          ? 'errored'
          : runtime.signal.aborted
            ? 'cancelled'
            : 'not_started',
        failedPreflight?.cleanupComplete ?? true,
      );
      executions.push(skipped);
      for (const row of missingRows(assigned, skipped))
        rowsById.set(row.criterion_id, row);
      continue;
    }

    const checkDir = join(frozen.allocation.gradeDir, 'checks', check.id);
    const implementation = frozen.implementations.find(
      (candidate) => candidate.check_id === check.id,
    );
    const expectedConnection = frozen.connections[check.id];
    let execution: CheckerExecution | GauntletCheckExecution;
    try {
      if (implementation === undefined) {
        throw new Error(`checker implementation is missing for ${check.id}`);
      }
      const environment = runtime.envForCheck(check);
      const connection = runtime.connectionForCheck(check);
      if (!sameConnection(connection, expectedConnection ?? null)) {
        throw new Error(`runtime checker connection changed for ${check.id}`);
      }
      const input: CheckerInput = {
        schema_version: 1,
        invocation_id: `${frozen.allocation.gradeId}-${check.id}`,
        check_id: check.id,
        evidence_root: frozen.input.root,
        inventory: frozen.input.files,
        rubric_sha256: frozen.rubric.sha256,
        criteria: assigned,
        config: check.config ?? {},
        connection: expectedConnection ?? null,
        deadline_at_ms: Date.now() + check.timeout_seconds * 1000,
      };
      const context: CheckContext = {
        input,
        checkDir,
        env: environment,
        signal: runtime.signal,
        expectedImplementation: {
          path: implementation.path,
          sha256: implementation.sha256,
        },
      };
      if (implementation.kind === 'gauntlet-assess') {
        const contractFailure = contractFailures.get(check.id);
        if (contractFailure !== undefined) {
          execution = executionError(
            check.id,
            contractFailure.error,
            'errored',
            contractFailure.cleanupComplete,
          );
        } else {
          const assessment = await runGauntletCheck({
            binary: implementation.path,
            rubric: frozen.rubric,
            context,
            contractProbed: true,
            ...(runtime.initialGauntlet !== undefined &&
            frozen.recipe.checks.length === 1
              ? {
                  roleStore: runtime.initialGauntlet.roleStore,
                  outputDir: runtime.initialGauntlet.outputDir,
                  initialAllocation: true,
                  ...(runtime.initialGauntlet.deadlineMs === undefined
                    ? {}
                    : { deadlineMs: runtime.initialGauntlet.deadlineMs }),
                  ...(runtime.initialGauntlet.maxTime === undefined
                    ? {}
                    : { maxTime: runtime.initialGauntlet.maxTime }),
                  ...(runtime.initialGauntlet.shouldStop === undefined
                    ? {}
                    : { shouldStop: runtime.initialGauntlet.shouldStop }),
                }
              : {}),
          });
          const withArtifacts = copyGauntletArtifacts(
            assessment,
            checkDir,
            runtime.initialGauntlet !== undefined &&
              frozen.recipe.checks.length === 1
              ? runtime.initialGauntlet.outputDir
              : undefined,
          );
          execution = withArtifacts;
          if (
            runtime.initialGauntlet !== undefined &&
            frozen.recipe.checks.length === 1
          ) {
            compatibilityGauntlet = withArtifacts;
          }
        }
      } else {
        execution = await runExecutableCheck(implementation.path, context);
      }
    } catch (error: unknown) {
      execution = executionError(check.id, message(error));
    }

    // The evidence snapshot is an immutable input boundary. A checker that
    // modifies it invalidates this invocation and stops later launches.
    try {
      assertLogicalEvidence(frozen.input.root, frozen.input.files);
    } catch (error: unknown) {
      execution = {
        ...execution,
        status: 'errored',
        result: null,
        artifacts: [],
        error: `retained evidence changed during ${check.id}: ${message(error)}`,
      };
      halt = true;
      globalError = execution.error;
      stopCause = stopCause ?? 'evidence_mutation';
    }

    executions.push(checkerExecution(execution));
    for (const row of rowsForExecution(assigned, execution))
      rowsById.set(row.criterion_id, row);
    const executionStopCause = stopCauseForExecution(execution);
    if (isStopExecution(execution) || executionStopCause !== undefined) {
      halt = true;
      stopCause = stopCause ?? executionStopCause;
      if (execution.error !== null) globalError = execution.error;
    }
    if (runtime.signal.aborted) {
      halt = true;
      globalError = globalError ?? 'grading was cancelled';
      stopCause = stopCause ?? 'cancelled';
    }
  }

  // The initial compatibility hook owns the normal runner's parent-stop
  // observer. Sample it after all checker artifacts and accounting have been
  // gathered, immediately before publishing the immutable grade, so a stop
  // that arrives after role settlement cannot be lost in this boundary.
  const initialParentStopped =
    runtime.initialGauntlet !== undefined &&
    frozen.recipe.checks.length === 1 &&
    runtime.initialGauntlet.shouldStop?.() === true;
  if (initialParentStopped) {
    stopCause = stopCause ?? 'cancelled';
    globalError = globalError ?? 'grading was cancelled';
  }

  const criteria = frozen.rubric.criteria.map((criterion) => {
    const row = rowsById.get(criterion.criterion_id);
    if (row !== undefined) return row;
    return {
      criterion_id: criterion.criterion_id,
      verdict: 'not_assessed' as const,
      observation: '',
      basis: '',
      limitations: 'criterion was not assigned a checker',
      evidence: [],
    };
  });
  const status: GradeRecord['status'] =
    runtime.signal.aborted || initialParentStopped || stopCause === 'cancelled'
      ? 'cancelled'
      : 'completed';
  const grade = gradeRecord({
    allocation: frozen.allocation,
    input: sourceRefFromInput(frozen.input, frozen.allocation.sourcePath),
    requestSha,
    createdAt,
    checks: executions,
    criteria,
    status,
    error: globalError,
  });
  publishGrade(
    frozen.allocation,
    grade,
    renderGrade(frozen.allocation.gradeDir, grade),
  );
  return {
    grade,
    gauntlet: compatibilityGauntlet,
    ...(stopCause === undefined ? {} : { stopCause }),
  };
}

/** Prepare every selected source, then run the valid frozen grades serially. */
export async function gradeRetainedRuns(args: {
  runPaths: string[];
  recipePath: string;
  gradesRoot: string;
  credentialsPath: string;
  gauntletBin: string;
  signal: AbortSignal;
}): Promise<GradeRecord[]> {
  const selected = args.runPaths.map((path) => resolve(path));
  if (selected.length === 0)
    throw new Error('at least one retained run path is required');
  // This check must precede every allocator call, including the first refusal.
  assertGradeOutputDisjoint(args.gradesRoot, selected);

  let recipeBytes = '';
  let recipe: Recipe | null = null;
  let explicitRubric: Rubric | null = null;
  let globalPreparationError: string | null = null;
  try {
    const recipePath = recipePathValue(args.recipePath);
    recipeBytes = readFileSync(recipePath, 'utf8');
    recipe = loadRecipeBytes(recipePath, recipeBytes);
    if (recipe.rubric !== 'retained') {
      const rubricBytes = readFileSync(recipe.rubric, 'utf8');
      explicitRubric = parseRubric(rubricBytes);
      validateAssignments(recipe, explicitRubric);
    }
  } catch (error: unknown) {
    globalPreparationError = message(error);
  }

  let credentials: Readonly<
    Record<string, import('../contracts/credential.ts').Credential>
  > = {};
  if (recipe?.checks.some((check) => check.credential !== undefined)) {
    try {
      credentials = loadCredentialsFile(args.credentialsPath).credentials;
    } catch (error: unknown) {
      globalPreparationError = globalPreparationError ?? message(error);
    }
  }

  const allocations = selected.map((path) =>
    allocateGrade(args.gradesRoot, path),
  );
  const prepared: Array<PreparedRuntime | null> = new Array(
    allocations.length,
  ).fill(null);
  const grades: Array<GradeRecord | null> = new Array(allocations.length).fill(
    null,
  );
  const baseEnv = safeBaseEnvironment();

  for (let index = 0; index < allocations.length; index += 1) {
    const allocation = allocations[index];
    const runPath = selected[index];
    if (allocation === undefined || runPath === undefined) continue;
    if (recipe === null) {
      const error = globalPreparationError ?? 'grading recipe is invalid';
      grades[index] = refusal(allocation, error, {
        recipe: recipe,
        recipePath:
          recipe === null
            ? resolve(args.recipePath)
            : recipePathValue(args.recipePath),
        recipeBytes,
      });
      continue;
    }
    try {
      prepared[index] = prepareRuntime(
        allocation,
        runPath,
        recipe,
        recipePathValue(args.recipePath),
        recipeBytes,
        explicitRubric,
        credentials,
        baseEnv,
        args.gauntletBin,
      );
    } catch (error: unknown) {
      const metadata =
        error instanceof RuntimePreparationError ? error.metadata : undefined;
      const preparationError = globalPreparationError ?? message(error);
      const refusalMetadata = {
        ...(metadata?.input === null || metadata?.input === undefined
          ? {}
          : { input: metadata.input }),
        ...(metadata?.rubric !== null && metadata?.rubric !== undefined
          ? { rubric: metadata.rubric }
          : explicitRubric === null
            ? {}
            : { rubric: explicitRubric }),
        ...(metadata?.implementations === undefined
          ? {}
          : { implementations: metadata.implementations }),
        ...(metadata?.connections === undefined
          ? {}
          : { connections: metadata.connections }),
        recipe,
        recipePath: recipePathValue(args.recipePath),
        recipeBytes,
      } satisfies Parameters<typeof refusal>[2];
      grades[index] = refusal(allocation, preparationError, refusalMetadata);
    }
  }

  // Freeze every admitted source before probing any provider contract. The
  // subsequent probe pass is provider-free, so no source can launch assessment
  // work while another selected source still has an unfrozen request.
  const stop = stopSignal(args.signal);
  const admissions: Array<PreparedAdmission | null> = new Array(
    allocations.length,
  ).fill(null);
  const runtimeFor = (item: PreparedRuntime): GradeRuntime => ({
    gauntletBin: args.gauntletBin,
    envForCheck: (check) => item.environments.get(check.id) ?? { ...baseEnv },
    connectionForCheck: (check) => item.connections.get(check.id) ?? null,
    signal: stop.controller.signal,
  });
  try {
    for (const [index, item] of prepared.entries()) {
      if (item === null) continue;
      try {
        const frozen = freezePreparedGrade(item.prepared, runtimeFor(item));
        admissions[index] = {
          ...frozen,
          contractFailures: new Map(),
        };
      } catch (error: unknown) {
        const allocation = allocations[index];
        if (allocation === undefined) continue;
        const preparedGrade = item.prepared;
        grades[index] = refusal(allocation, message(error), {
          input: preparedGrade.input,
          rubric: preparedGrade.rubric,
          implementations: preparedGrade.implementations,
          connections: preparedGrade.connections,
          recipe: preparedGrade.recipe,
          recipePath: preparedGrade.recipePath,
          recipeBytes: preparedGrade.recipeBytes,
        });
        prepared[index] = null;
      }
    }

    let globalPreflightStop: GlobalStop | undefined;
    for (const [index, item] of prepared.entries()) {
      const admission = admissions[index];
      if (item === null || admission === null || admission === undefined)
        continue;
      if (globalPreflightStop !== undefined) {
        admissions[index] = { ...admission, globalStop: globalPreflightStop };
        continue;
      }
      const probe = await probeAssessmentContracts(
        admission.prepared,
        runtimeFor(item),
      );
      const withProbes: PreparedAdmission = {
        ...admission,
        contractFailures: probe.failures,
      };
      admissions[index] = withProbes;
      const cleanupFailure = [...probe.failures.values()].find(
        (failure) => !failure.cleanupComplete,
      );
      if (cleanupFailure !== undefined) {
        globalPreflightStop = {
          cause: 'cleanup_failed',
          error: cleanupFailure.error,
        };
        for (let prior = 0; prior <= index; prior += 1) {
          const priorAdmission = admissions[prior];
          if (priorAdmission !== null && priorAdmission !== undefined) {
            admissions[prior] = {
              ...priorAdmission,
              globalStop: globalPreflightStop,
            };
          }
        }
      }
    }

    // A typed stop and its diagnostic are shared across source grades, while
    // each check still retains its own finite process result and not-started
    // rows. Only operator cancellation aborts the shared signal: typed
    // provider/lifecycle stops must remain distinguishable from cancellation.
    let globalStop: GlobalStop | undefined;
    for (const [index, item] of prepared.entries()) {
      const admission = admissions[index];
      if (item === null || admission === null || admission === undefined)
        continue;
      const outcome = await runPreparedGrade(item.prepared, {
        ...runtimeFor(item),
        admission,
        ...(globalStop === undefined ? {} : { globalStop }),
      });
      grades[index] = outcome.grade;
      if (outcome.stopCause !== undefined) {
        globalStop = {
          cause: outcome.stopCause,
          error:
            outcome.grade.error ??
            `grading stopped after ${outcome.stopCause} was observed`,
        };
        if (outcome.stopCause === 'cancelled') stop.controller.abort();
      } else if (gradeRequiresStop(outcome.grade)) {
        stop.controller.abort();
      }
    }
  } finally {
    stop.detach();
  }
  return grades.filter((grade): grade is GradeRecord => grade !== null);
}
