import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type CommandRunner,
  defaultCommandRunner,
} from '../agents/command-runner.ts';
import type { LiveSpendLock } from '../campaign/locks.ts';
import type {
  GradeRecord,
  GradingInput,
  Recipe,
} from '../contracts/grading.ts';
import { loadCredentialsFile } from '../credentials/file.ts';
import { mantleBaseUrl, resolveApiKeyEnvName } from '../credentials/resolve.ts';
import {
  assertLogicalEvidence,
  copyRegularFiles,
  evidenceDigest,
  writeDerivedIndex,
} from '../grading/files.ts';
import {
  prepareRetainedInput,
  type RetainedSourceContextBinding,
  stageRetainedSourceProjection,
} from '../grading/input.ts';
import { gradingExitCode, loadRecipeBytes } from '../grading/recipe.ts';
import { publishGradingRefusal } from '../grading/service.ts';
import { allocateGrade, assertGradeOutputDisjoint } from '../grading/store.ts';
import { removeTree } from '../remove-tree.ts';
import { loadCredentialConfig } from './config.ts';
import {
  buildContainer,
  type CapturedGradingContainerIdentity,
  type GradingContainerLease,
  GradingContainerReconciliationError,
  leaseToJobContainerEvidence,
  reconcileGradingContainer,
  requireDockerExecEnvFile,
  scopedExecContainerArgs,
} from './container.ts';
import { ApplianceError } from './errors.ts';
import { writePrivateText } from './fs.ts';
import {
  loadGradingCredentialBundleEnv,
  stageGradingCredentials,
} from './grading-credentials.ts';
import { verifyGradingDependencies } from './grading-dependencies.ts';
import {
  inspectGradingCoverage,
  readGradingCheckerFacts,
} from './grading-results.ts';
import { createJob, readJob, updateJob } from './jobs.ts';
import { withMutationLocks } from './locks.ts';
import {
  type GradingPreflightResult,
  postflightDirtyCheck,
  preflightGradingJob,
} from './preflight.ts';
import {
  type LiveCommandResult,
  type LiveProcessInfo,
  launchLiveCommand,
} from './process.ts';
import { writeGradingProvenance } from './provenance.ts';
import { assertNoFollowDirChain, ensurePrivateDirNoFollow } from './safe-fs.ts';
import {
  type ApplianceGradeRequest,
  ApplianceGradeRequestSchema,
  type GradingCredentialScope,
  GradingCredentialScopeSchema,
  type GradingEvidenceMount,
  type GradingMounts,
  type JobRecord,
  type LoadedApplianceStateConfig,
} from './types.ts';

export type { ApplianceGradeRequest } from './types.ts';

function gradingScopeForRecipe(
  loaded: LoadedApplianceStateConfig,
  recipe: Recipe,
): GradingCredentialScope {
  let credentials:
    | ReturnType<typeof loadCredentialsFile>['credentials']
    | null = null;
  const checks = recipe.checks.map((check) => {
    if (check.credential === undefined) {
      return {
        check_id: check.id,
        credential: null,
        api_key_env: null,
        api: null,
        model: null,
        endpoint: null,
      };
    }
    credentials ??= loadCredentialsFile(
      join(loaded.config.evals.path, 'credentials.yaml'),
    ).credentials;
    const credential = credentials[check.credential];
    if (credential === undefined) {
      throw new ApplianceError(
        'config_invalid',
        'arguments',
        `checker credential '${check.credential}' is not configured`,
      );
    }
    const apiKeyEnv =
      credential.api === 'mantle'
        ? (credential.api_key_env ?? 'AWS_BEARER_TOKEN_BEDROCK')
        : resolveApiKeyEnvName(
            credential,
            check.checker === 'gauntlet-assess'
              ? 'ANTHROPIC_API_KEY'
              : undefined,
          );
    const endpoint =
      credential.api === 'mantle' && credential.region !== undefined
        ? mantleBaseUrl(credential.region)
        : (credential.base_url ?? null);
    return {
      check_id: check.id,
      credential: check.credential,
      api_key_env: apiKeyEnv,
      api: credential.api,
      model: credential.model,
      endpoint,
    };
  });
  return GradingCredentialScopeSchema.parse({
    schemaVersion: 1,
    kind: 'grading',
    agent: null,
    oauth: null,
    checks,
  });
}

/** Build a frozen request from the exact bytes and checkout identities read by
 * the appliance command action. */
export function buildGradingRequest(args: {
  loaded: LoadedApplianceStateConfig;
  runPaths: readonly string[];
  recipePath: string;
  evalsSha: string;
  gauntletSha: string;
  runner: CommandRunner;
}): ApplianceGradeRequest {
  const recipePath = resolve(args.recipePath);
  assertNoFollowDirChain(
    args.loaded.config.evals.path,
    resolve(recipePath, '..'),
    'grading recipe',
  );
  requireRegularFile(recipePath, 'grading recipe');
  const recipeBytes = readFileSync(recipePath);
  const recipe = loadRecipeBytes(recipePath, recipeBytes.toString('utf8'));
  verifyGradingDependencies({
    loaded: args.loaded,
    recipe,
    recipePath,
    evalsSha: args.evalsSha,
    runner: args.runner,
  });
  return ApplianceGradeRequestSchema.parse({
    run_paths: [...args.runPaths].map((path) => resolve(path)),
    recipe_path: recipePath,
    recipe_sha256: createHash('sha256').update(recipeBytes).digest('hex'),
    evals_sha: args.evalsSha,
    gauntlet_sha: args.gauntletSha,
    grades_root: applianceGradesRoot(args.loaded),
    scope: gradingScopeForRecipe(args.loaded, recipe),
  });
}

function applianceGradesRoot(loaded: LoadedApplianceStateConfig): string {
  return resolve(
    loaded.config.grading_root ?? join(loaded.config.root, 'grades'),
  );
}

type PreparedSource = {
  readonly originalPath: string;
  readonly containerPath: string;
  readonly input: GradingInput;
  readonly sourceContext: RetainedSourceContextBinding;
};

type RefusedSource = {
  readonly originalPath: string;
  readonly grade: GradeRecord;
  readonly error: string;
};

type GradingPartition = {
  readonly privateRoot: string;
  readonly mounts: GradingMounts;
  readonly evidenceMount: GradingEvidenceMount;
  readonly evidenceManifestPath: string;
  readonly valid: readonly PreparedSource[];
  readonly refused: readonly RefusedSource[];
  readonly gradeDirs: readonly string[];
};

function privateRootForJob(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
): string {
  const root = join(loaded.config.root, 'grading-private', jobId);
  ensurePrivateDirNoFollow(loaded.config.root, root, 'grading private root');
  return root;
}

function safePathComponent(value: string, label: string): string {
  if (
    value === '' ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new ApplianceError(
      'config_invalid',
      'grading-preparation',
      `${label} is not a safe path component: ${value}`,
    );
  }
  return value;
}

function ensurePrivateDirectory(
  _loaded: LoadedApplianceStateConfig,
  root: string,
  path: string,
  label: string,
): void {
  ensurePrivateDirNoFollow(root, path, label);
  chmodSync(resolve(path), 0o700);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function removeCapturedGradingContainer(
  runner: CommandRunner,
  identity: Pick<CapturedGradingContainerIdentity, 'id'>,
): void {
  // The worker owns this exact captured creation identity. Removing by the
  // configured name could target a replacement container after a race; the
  // immutable full ID is the only termination target accepted here.
  const result = runner.run('docker', ['rm', '-f', identity.id]);
  if (result.status !== 0) {
    throw new ApplianceError(
      'container_recreate_required',
      'grading-cleanup',
      `cleanup of captured grading container ${identity.id} failed with exit ${result.status ?? 'null'}`,
    );
  }
}

function stageRetainedSources(args: {
  loaded: LoadedApplianceStateConfig;
  jobId: string;
  request: ApplianceGradeRequest;
  preflight: GradingPreflightResult;
}): GradingPartition {
  const gradesRoot = resolve(args.request.grades_root);
  // The complete original selection is checked before private staging or any
  // refusal allocator can mutate the configured grade root.
  assertGradeOutputDisjoint(gradesRoot, args.request.run_paths);
  ensurePrivateDirNoFollow(
    args.loaded.config.root,
    gradesRoot,
    'grading output root',
  );

  const privateRoot = privateRootForJob(args.loaded, args.jobId);
  const inputHostRoot = join(privateRoot, 'input');
  const evidenceHostRoot = join(privateRoot, 'evidence');
  const snapshotRoot = join(privateRoot, 'snapshots');
  for (const [path, label] of [
    [inputHostRoot, 'grading input root'],
    [evidenceHostRoot, 'grading evidence root'],
    [snapshotRoot, 'grading snapshot root'],
  ] as const) {
    ensurePrivateDirectory(args.loaded, privateRoot, path, label);
  }

  const valid: PreparedSource[] = [];
  const refused: RefusedSource[] = [];
  for (const [index, originalRaw] of args.request.run_paths.entries()) {
    const originalPath = resolve(originalRaw);
    try {
      const sourceName = safePathComponent(
        basename(originalPath),
        'retained source name',
      );
      const sourceStage = join(inputHostRoot, `source-${index}`, sourceName);
      ensurePrivateDirectory(
        args.loaded,
        privateRoot,
        dirnameFor(sourceStage),
        'retained source staging root',
      );
      const projection = stageRetainedSourceProjection(
        originalPath,
        sourceStage,
      );
      const snapshot = allocateGrade(snapshotRoot, sourceStage);
      const input = prepareRetainedInput(
        sourceStage,
        snapshot,
        projection.context,
      );
      const evidencePath = join(evidenceHostRoot, `source-${index}`);
      ensurePrivateDirectory(
        args.loaded,
        privateRoot,
        evidencePath,
        'normalized evidence staging root',
      );
      copyRegularFiles(
        input.root,
        evidencePath,
        input.files.map((file) => file.path),
        input.files,
      );
      writeDerivedIndex(evidencePath, input.files);
      assertLogicalEvidence(evidencePath, input.files);
      if (evidenceDigest(input.files) !== input.sha256) {
        throw new Error(
          `normalized evidence digest changed for ${originalPath}`,
        );
      }
      valid.push({
        originalPath,
        containerPath: `/run/quorum/grading-input/source-${index}/${sourceName}`,
        input,
        sourceContext: projection.context,
      });
    } catch (error: unknown) {
      const message = errorText(error);
      const allocation = allocateGrade(gradesRoot, originalPath);
      const grade = publishGradingRefusal(allocation, message, {
        recipe: args.preflight.recipe,
        recipePath: args.request.recipe_path,
        recipeBytes: args.preflight.recipeBytes,
      });
      refused.push({ originalPath, grade, error: message });
    }
  }

  const mounts: GradingMounts = {
    inputHostRoot,
    inputContainerRoot: '/run/quorum/grading-input',
    gradesHostRoot: gradesRoot,
    gradesContainerRoot: '/run/quorum/grading-output',
  };
  const evidenceMount: GradingEvidenceMount = {
    evidenceHostRoot,
    evidenceContainerRoot: '/run/quorum/grading-evidence',
  };
  const evidenceManifestPath = join(evidenceHostRoot, 'manifest.json');
  if (valid.length > 0) {
    writePrivateText(
      evidenceManifestPath,
      `${JSON.stringify(
        {
          schema_version: 1,
          inputs: valid.map((source) => ({
            source_path: source.containerPath,
            evidence_path: `source-${args.request.run_paths.indexOf(source.originalPath)}`,
            sha256: source.input.sha256,
            source_context_path: source.sourceContext.path,
            source_context_sha256: source.sourceContext.sha256,
          })),
        },
        null,
        2,
      )}\n`,
    );
  }
  return {
    privateRoot,
    mounts,
    evidenceMount,
    evidenceManifestPath,
    valid,
    refused,
    gradeDirs: refused.map((item) => join(gradesRoot, item.grade.grade_id)),
  };
}

function dirnameFor(path: string): string {
  const pieces = path.split('/');
  pieces.pop();
  return pieces.join('/') || '/';
}

function contains(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function requireRegularFile(path: string, label: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw new ApplianceError(
      'config_invalid',
      'arguments',
      `${label} must be a regular file: ${path}`,
    );
  }
}

function requireRealDirectory(path: string, label: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ApplianceError(
      'config_invalid',
      'arguments',
      `${label} must be a real directory: ${path}`,
    );
  }
}

function validateRequest(
  loaded: LoadedApplianceStateConfig,
  rawRequest: ApplianceGradeRequest,
  runner: CommandRunner = defaultCommandRunner,
): ApplianceGradeRequest {
  const request = ApplianceGradeRequestSchema.parse(rawRequest);
  const resultsRoot = resolve(loaded.config.container.results_root);
  const evalsRoot = resolve(loaded.config.evals.path);
  const gradesRoot = applianceGradesRoot(loaded);

  if (resolve(request.grades_root) !== gradesRoot) {
    throw new ApplianceError(
      'config_invalid',
      'arguments',
      `grading output root must equal configured grading_root ${gradesRoot}`,
    );
  }
  // Check every original selection before any allocator or refusal write.
  assertGradeOutputDisjoint(gradesRoot, request.run_paths);
  for (const runPath of request.run_paths) {
    const selected = resolve(runPath);
    if (!contains(resultsRoot, selected)) {
      throw new ApplianceError(
        'config_invalid',
        'arguments',
        `retained run must stay under configured results root ${resultsRoot}: ${runPath}`,
      );
    }
    requireRealDirectory(selected, 'retained run');
  }

  const recipePath = resolve(request.recipe_path);
  if (!contains(evalsRoot, recipePath)) {
    throw new ApplianceError(
      'config_invalid',
      'arguments',
      `grading recipe must stay under pinned evals checkout ${evalsRoot}: ${request.recipe_path}`,
    );
  }
  assertNoFollowDirChain(
    evalsRoot,
    resolve(recipePath, '..'),
    'grading recipe',
  );
  requireRegularFile(recipePath, 'grading recipe');
  const recipeBytes = readFileSync(recipePath);
  const recipeSha = createHash('sha256').update(recipeBytes).digest('hex');
  if (recipeSha !== request.recipe_sha256) {
    throw new ApplianceError(
      'config_invalid',
      'arguments',
      `grading recipe digest does not match the frozen request: ${recipeSha} != ${request.recipe_sha256}`,
    );
  }
  const recipe = loadRecipeBytes(recipePath, recipeBytes.toString('utf8'));
  const scope = GradingCredentialScopeSchema.parse(request.scope);
  const recipeIds = recipe.checks.map((check) => check.id);
  const scopeIds = scope.checks.map((check) => check.check_id);
  if (
    recipeIds.length !== scopeIds.length ||
    recipeIds.some((id) => !scopeIds.includes(id))
  ) {
    throw new ApplianceError(
      'config_invalid',
      'arguments',
      'grading credential scope check coverage does not match the frozen recipe',
    );
  }
  for (const check of recipe.checks) {
    const selected = scope.checks.find(
      (candidate) => candidate.check_id === check.id,
    );
    if (
      selected === undefined ||
      selected.credential !== (check.credential ?? null)
    ) {
      throw new ApplianceError(
        'config_invalid',
        'arguments',
        `grading credential selection does not match checker ${check.id}`,
      );
    }
    if (check.checker !== 'gauntlet-assess') {
      if (!contains(evalsRoot, check.checker)) {
        throw new ApplianceError(
          'config_invalid',
          'arguments',
          `grading checker ${check.id} must stay under pinned evals checkout ${evalsRoot}`,
        );
      }
      requireRegularFile(check.checker, `grading checker ${check.id}`);
      if (((lstatSync(check.checker)?.mode ?? 0) & 0o111) === 0) {
        // The executable bit check is deliberately explicit before a worker
        // can use the pinned path.
        throw new ApplianceError(
          'config_invalid',
          'arguments',
          `grading checker ${check.id} is not executable: ${check.checker}`,
        );
      }
    }
  }
  verifyGradingDependencies({
    loaded,
    recipe,
    recipePath,
    evalsSha: request.evals_sha,
    runner,
  });
  return {
    ...request,
    run_paths: request.run_paths.map((path) => resolve(path)),
    recipe_path: recipePath,
    grades_root: gradesRoot,
    scope,
  };
}

const TERMINAL_GRADING_JOB_STATUSES = new Set([
  'done',
  'failed',
  'cancelled',
  'lost',
  'quarantined',
]);

function isTerminalGradingStatus(status: JobRecord['status']): boolean {
  return TERMINAL_GRADING_JOB_STATUSES.has(status);
}

function gradeDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  const directories: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      if (entry.isSymbolicLink()) {
        throw new ApplianceError(
          'config_invalid',
          'grading-output',
          `grading output contains a symlinked entry: ${entry.name}`,
        );
      }
      continue;
    }
    const path = join(root, entry.name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ApplianceError(
        'config_invalid',
        'grading-output',
        `grading output entry is not a real directory: ${path}`,
      );
    }
    directories.push(resolve(path));
  }
  return directories.sort();
}

function newlyCreatedGradeDirectories(
  root: string,
  before: ReadonlySet<string>,
): string[] {
  return gradeDirectories(root).filter((path) => !before.has(path));
}

function updateGradingProcess(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
  processInfo: LiveProcessInfo,
  containerPgid: number | null,
): void {
  const hostPid = processInfo.host_pid ?? process.pid;
  const hostPgid = processInfo.host_pgid ?? hostPid;
  updateJob(loaded, jobId, (current) => ({
    ...current,
    status: current.status === 'preflighting' ? 'running' : current.status,
    process: {
      host_pid: hostPid > 1 ? hostPid : process.pid,
      host_pgid: hostPgid > 1 ? hostPgid : process.pid,
      container_pid: containerPgid,
      container_pgid: containerPgid,
    },
  }));
}

function gradingExecArgs(
  loaded: LoadedApplianceStateConfig,
  lease: GradingContainerLease,
  _jobId: string,
  runPaths: readonly string[],
  recipePath: string,
  scopeEnvFile: string,
): string[] {
  // The inner command remains the ordinary `quorum grade` invocation. The
  // short setsid supervisor gives cancellation one process group to target and
  // emits its group id because grading mounts intentionally keep the retained
  // results root read-only (there is no pid-file mount in grading mode).
  const script = [
    'set -euo pipefail',
    'setsid --wait bash -lc \'echo "__QUORUM_GRADING_PID=$$"; exec "$@"\' appliance-grading "$@"',
  ].join('\n');
  return scopedExecContainerArgs(
    loaded,
    lease,
    [
      'bash',
      '-lc',
      script,
      'appliance-grading',
      'quorum',
      'grade',
      ...runPaths,
      '--grader',
      recipePath,
      '--grades-root',
      '/run/quorum/grading-output',
    ],
    { execEnvFile: scopeEnvFile },
  );
}

function gradingRecipeContainerPath(
  loaded: LoadedApplianceStateConfig,
  recipePath: string,
): string {
  const root = resolve(loaded.config.evals.path);
  const rel = relative(root, resolve(recipePath));
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new ApplianceError(
      'config_invalid',
      'grading-worker',
      `grading recipe is outside the pinned evals checkout: ${recipePath}`,
    );
  }
  return `/workspace/evals/${rel.split(sep).join('/')}`;
}

function gradingSources(valid: readonly PreparedSource[]): Array<{
  readonly key: string;
  readonly path: string;
  readonly run_id: string | null;
  readonly mode: 'conversation' | 'legacy';
  readonly sha256: string;
}> {
  return valid.map((source) => ({
    key: source.originalPath,
    path: source.originalPath,
    run_id: source.input.source.run_id,
    mode: source.input.source.mode,
    sha256: source.input.sha256,
  }));
}

function gradeDispatch(
  request: ApplianceGradeRequest,
  partition: GradingPartition,
  gradeDirs: readonly string[],
) {
  return {
    requested_run_paths: [...request.run_paths],
    container_run_paths: partition.valid.map((source) => source.containerPath),
    refused_run_paths: partition.refused.map((source) => source.originalPath),
    grade_dirs: [...gradeDirs],
  };
}

function markGradingTerminal(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
  status: JobRecord['status'],
  exitCode: number | null,
  summary: string,
  gradeDirs: readonly string[],
  dispatch: ReturnType<typeof gradeDispatch>,
): void {
  updateJob(loaded, jobId, (current) => {
    // Cancellation/recovery owns a terminal record once it has observed the
    // exact lifecycle identity. A late worker settlement must preserve that
    // outcome instead of rewriting it with a stale launch result.
    if (isTerminalGradingStatus(current.status)) return current;
    return {
      ...current,
      status,
      finished_at: new Date().toISOString(),
      artifacts: {
        ...current.artifacts,
        grade_dirs: [...gradeDirs],
      },
      grading_dispatch: dispatch,
      progress: {
        last_heartbeat_at: new Date().toISOString(),
        running: 0,
        done: gradeDirs.length,
        queued: 0,
      },
      result: { exit_code: exitCode, summary },
      error:
        status === 'failed' || status === 'lost'
          ? {
              code: 'config_invalid',
              step: 'grading-worker',
              message: summary,
            }
          : null,
    };
  });
}

/** Create the immutable helper-owned grading receipt before any worker launch. */
export async function submitGradingJob(args: {
  loaded: LoadedApplianceStateConfig;
  request: ApplianceGradeRequest;
  requester: {
    agent: string | null;
    thread?: string | null;
    task?: string | null;
  };
  runner?: CommandRunner;
}): Promise<JobRecord> {
  const request = validateRequest(
    args.loaded,
    args.request,
    args.runner ?? defaultCommandRunner,
  );
  return createJob(args.loaded, {
    kind: 'grade',
    superpowersRef: 'HEAD',
    argv: [
      'quorum',
      'grade',
      ...request.run_paths,
      '--grader',
      request.recipe_path,
    ],
    requester: args.requester,
    credentialSelection: null,
    credentialScope: request.scope,
    credentialScopeSourceEvalsSha: request.evals_sha,
    gradingRequest: request,
  });
}

export async function runGradingJob(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
  runner?: CommandRunner,
): Promise<void> {
  const commandRunner = runner;
  let privateRoot: string | null = null;
  let capturedLease: GradingContainerLease | null = null;
  let capturedIdentity: CapturedGradingContainerIdentity | null = null;
  let reconciliationFailure: GradingContainerReconciliationError | null = null;
  let capturedRunner: CommandRunner | null = null;
  let workerError: ApplianceError | null = null;
  const cleanupGradingResources = (host: LiveSpendLock): void => {
    let cleanupFailure: unknown = null;
    let terminationUnresolved = false;
    const cleanupIdentity = capturedLease ?? capturedIdentity;
    if (cleanupIdentity !== null && capturedRunner !== null) {
      try {
        removeCapturedGradingContainer(capturedRunner, cleanupIdentity);
        if (reconciliationFailure !== null) {
          updateJob(loaded, jobId, (current) => ({
            ...current,
            grading_container_capture:
              current.grading_container_capture == null
                ? null
                : {
                    ...current.grading_container_capture,
                    settlement: { status: 'removed', error: null },
                  },
          }));
        }
      } catch (error: unknown) {
        cleanupFailure =
          reconciliationFailure === null
            ? error
            : new ApplianceError(
                'container_recreate_required',
                'grading-cleanup',
                `${reconciliationFailure.message}; exact-ID settlement failed: ${errorText(error)}`,
              );
        terminationUnresolved = true;
        if (reconciliationFailure !== null) {
          try {
            updateJob(loaded, jobId, (current) => ({
              ...current,
              grading_container_capture:
                current.grading_container_capture == null
                  ? null
                  : {
                      ...current.grading_container_capture,
                      settlement: {
                        status: 'failed',
                        error: errorText(error),
                      },
                    },
            }));
          } catch {}
        }
      }
    }
    // Preserve the private tree when exact container removal is unresolved:
    // it is the recoverable evidence needed to diagnose and settle that
    // lifecycle failure. Once the container is gone, retire the staging tree
    // while the same lifecycle locks are still held.
    if (cleanupFailure === null && privateRoot !== null) {
      try {
        removeTree(privateRoot);
      } catch (error: unknown) {
        cleanupFailure = new ApplianceError(
          'container_recreate_required',
          'grading-cleanup',
          `cleanup of private grading staging failed: ${errorText(error)}`,
        );
      }
    }
    if (cleanupFailure === null) return;
    if (terminationUnresolved) {
      try {
        host.quarantine(
          `grading container ${cleanupIdentity?.id ?? '(captured identity unavailable)'} termination was not confirmed`,
        );
      } catch (error: unknown) {
        cleanupFailure = new ApplianceError(
          'container_recreate_required',
          'grading-cleanup',
          `${errorText(cleanupFailure)}; shared live-spend quarantine failed: ${errorText(error)}`,
        );
      }
    }
    const stable =
      cleanupFailure instanceof ApplianceError
        ? cleanupFailure
        : new ApplianceError(
            'container_recreate_required',
            'grading-cleanup',
            errorText(cleanupFailure),
          );
    try {
      updateJob(loaded, jobId, (current) => ({
        ...current,
        status: 'quarantined',
        finished_at: current.finished_at ?? new Date().toISOString(),
        result: { exit_code: 1, summary: stable.message },
        error: {
          code: stable.code,
          step: stable.step,
          message: stable.message,
        },
      }));
    } catch {}
    throw stable;
  };
  try {
    const initial = readJob(loaded, jobId);
    if (initial.kind !== 'grade' || initial.grading_request == null) {
      throw new ApplianceError(
        'config_invalid',
        'grading-worker',
        `job ${jobId} is not an appliance grading job`,
      );
    }
    if (isTerminalGradingStatus(initial.status)) return;

    await withMutationLocks(
      loaded,
      jobId,
      'grade',
      async () => {
        const job = readJob(loaded, jobId);
        if (job.kind !== 'grade' || job.grading_request == null) {
          throw new ApplianceError(
            'config_invalid',
            'grading-worker',
            `job ${jobId} is not an appliance grading job`,
          );
        }
        if (isTerminalGradingStatus(job.status)) return;
        const gradingRunner = commandRunner ?? defaultCommandRunner;
        const request = validateRequest(
          loaded,
          job.grading_request,
          gradingRunner,
        );
        if (
          job.credential_scope === null ||
          job.credential_scope.kind !== 'grading'
        ) {
          throw new ApplianceError(
            'config_invalid',
            'grading-worker',
            `job ${jobId} does not carry a grading credential scope`,
          );
        }
        if (
          JSON.stringify(job.credential_scope) !== JSON.stringify(request.scope)
        ) {
          throw new ApplianceError(
            'config_invalid',
            'grading-worker',
            `job ${jobId} grading scope does not match its frozen request`,
          );
        }

        const preflight = await preflightGradingJob({
          loaded,
          jobId,
          request,
          ...(commandRunner === undefined ? {} : { runner: commandRunner }),
        });
        updateJob(loaded, jobId, (current) => ({
          ...current,
          refs: preflight.refs,
          error: null,
        }));

        // Establish the cleanup authority before creating any descendant. If
        // preparation refuses halfway through, the finally block still owns
        // the private staging tree and can retire it safely.
        privateRoot = privateRootForJob(loaded, jobId);
        const partition = stageRetainedSources({
          loaded,
          jobId,
          request,
          preflight,
        });
        privateRoot = partition.privateRoot;
        const gradesRoot = resolve(request.grades_root);
        const beforeGradeDirs = new Set(gradeDirectories(gradesRoot));
        let gradeDirs = [...partition.gradeDirs];
        const dispatchBefore = gradeDispatch(request, partition, gradeDirs);
        updateJob(loaded, jobId, (current) => ({
          ...current,
          started_at: current.started_at ?? new Date().toISOString(),
          grading_dispatch: dispatchBefore,
          artifacts: {
            ...current.artifacts,
            grade_dirs: gradeDirs,
          },
          progress: {
            last_heartbeat_at: new Date().toISOString(),
            running: partition.valid.length,
            done: partition.refused.length,
            queued: partition.valid.length,
          },
        }));

        if (partition.valid.length === 0) {
          markGradingTerminal(
            loaded,
            jobId,
            'done',
            2,
            'all retained sources were refused',
            gradeDirs,
            dispatchBefore,
          );
          return;
        }

        capturedRunner = gradingRunner;
        requireDockerExecEnvFile(gradingRunner);
        buildContainer(loaded, gradingRunner);

        const hasCredentialMaterial = request.scope.checks.some(
          (check) => check.credential !== null,
        );
        let gradingCredentialRoot: string | null = null;
        let credentialBundle: { name: 'blessed'; bundle_id: string } | null =
          null;
        if (hasCredentialMaterial) {
          const credentialLoaded = loadCredentialConfig(loaded.configPath);
          const bundleEnv = loadGradingCredentialBundleEnv(
            loaded,
            request.scope,
          );
          const staged = stageGradingCredentials({
            loaded,
            scope: request.scope,
            bundleEnv,
            stageRoot: join(partition.privateRoot, 'credentials'),
          });
          gradingCredentialRoot = staged.privateRoot;
          credentialBundle = {
            name: 'blessed',
            bundle_id: credentialLoaded.bundle.bundle_id,
          };
        }

        const scopeEnvFile = join(partition.privateRoot, 'scope.exec.env');
        const scopeBytes = Buffer.from(
          JSON.stringify(request.scope),
          'utf8',
        ).toString('base64');
        writePrivateText(
          scopeEnvFile,
          `QUORUM_GRADING_SCOPE_B64=${scopeBytes}\n`,
        );

        let lease: GradingContainerLease;
        try {
          lease = reconcileGradingContainer(
            loaded,
            gradingRunner,
            request.scope,
            partition.mounts,
            gradingCredentialRoot,
            partition.evidenceMount,
          );
        } catch (error: unknown) {
          if (error instanceof GradingContainerReconciliationError) {
            capturedIdentity = error.capturedIdentity;
            reconciliationFailure = error;
            updateJob(loaded, jobId, (current) => ({
              ...current,
              credential_bundle: credentialBundle,
              grading_container_capture: {
                name: error.capturedIdentity.name,
                id: error.capturedIdentity.id,
                rollback: {
                  status: 'failed',
                  error: error.rollbackError,
                },
                settlement: { status: 'pending', error: null },
              },
            }));
          }
          throw error;
        }
        capturedLease = lease;
        const containerEvidence = {
          ...leaseToJobContainerEvidence(lease),
          grading_mounts: lease.gradingMounts,
          grading_evidence_mount: lease.gradingEvidenceMount,
        };
        updateJob(loaded, jobId, (current) => ({
          ...current,
          credential_bundle: credentialBundle,
          container: containerEvidence,
        }));

        const recipeContainerPath = gradingRecipeContainerPath(
          loaded,
          request.recipe_path,
        );

        const commandArgs = gradingExecArgs(
          loaded,
          lease,
          jobId,
          partition.valid.map((source) => source.containerPath),
          recipeContainerPath,
          scopeEnvFile,
        );
        let processInfo: LiveProcessInfo | null = null;
        let observedStdout = '';
        let observedContainerPgid: number | null = null;
        const recordProgress = (): void => {
          updateJob(loaded, jobId, (current) => ({
            ...current,
            progress: {
              last_heartbeat_at: new Date().toISOString(),
              running: partition.valid.length,
              done: gradeDirs.length,
              queued: Math.max(0, partition.valid.length - gradeDirs.length),
            },
          }));
        };
        const streamStdout = (chunk: string): void => {
          observedStdout += chunk;
          const marker = observedStdout.match(/__QUORUM_GRADING_PID=(\d+)/);
          if (marker !== undefined && marker !== null) {
            const candidate = Number(marker[1]);
            if (Number.isSafeInteger(candidate) && candidate > 1) {
              observedContainerPgid = candidate;
              if (processInfo !== null) {
                updateGradingProcess(
                  loaded,
                  jobId,
                  processInfo,
                  observedContainerPgid,
                );
              }
            }
          }
          const current = readJob(loaded, jobId);
          appendFileSync(current.artifacts.stdout_log, chunk);
          const discovered = newlyCreatedGradeDirectories(
            gradesRoot,
            beforeGradeDirs,
          );
          if (discovered.length > 0) {
            gradeDirs = [...new Set([...partition.gradeDirs, ...discovered])];
            const dispatch = gradeDispatch(request, partition, gradeDirs);
            updateJob(loaded, jobId, (record) => ({
              ...record,
              artifacts: { ...record.artifacts, grade_dirs: gradeDirs },
              grading_dispatch: dispatch,
            }));
          }
          recordProgress();
        };
        const streamStderr = (chunk: string): void => {
          appendFileSync(readJob(loaded, jobId).artifacts.stderr_log, chunk);
        };
        const launchResult: LiveCommandResult = await launchLiveCommand({
          command: join(loaded.config.evals.path, 'scripts/evals-container'),
          args: commandArgs,
          ...(commandRunner === undefined ? {} : { runner: commandRunner }),
          onSpawn: (info) => {
            processInfo = info;
            updateGradingProcess(loaded, jobId, info, observedContainerPgid);
          },
          onStdout: streamStdout,
          onStderr: streamStderr,
        });
        processInfo ??= launchResult.process;
        updateGradingProcess(loaded, jobId, processInfo, observedContainerPgid);

        gradeDirs = [
          ...new Set([
            ...partition.gradeDirs,
            ...newlyCreatedGradeDirectories(gradesRoot, beforeGradeDirs),
          ]),
        ];
        const dispatch = gradeDispatch(request, partition, gradeDirs);
        updateJob(loaded, jobId, (current) => ({
          ...current,
          artifacts: { ...current.artifacts, grade_dirs: gradeDirs },
          grading_dispatch: dispatch,
        }));
        const coverage = inspectGradingCoverage({
          root: gradesRoot,
          request,
          dispatch,
          gradeDirs,
        });
        const current = readJob(loaded, jobId);
        if (coverage.error !== null) {
          const failureCode =
            launchResult.status === null || launchResult.status === 0
              ? 1
              : launchResult.status;
          markGradingTerminal(
            loaded,
            jobId,
            'failed',
            failureCode,
            coverage.error,
            gradeDirs,
            dispatch,
          );
        } else if (coverage.complete) {
          // The ordinary grading service freezes the selected implementation
          // into each request immediately before checker execution. Publish
          // provenance only after that execution evidence exists, using the
          // canonical launcher/hash and runtime recorded there. A selector such
          // as "gauntlet-assess" is not an implementation identity.
          const checkers = readGradingCheckerFacts({
            root: gradesRoot,
            gradeDirs,
            recipe: preflight.recipe,
            evalsSha: preflight.refs.evals_resolved_sha,
            gauntletSha: preflight.refs.gauntlet_built_sha,
          });
          writeGradingProvenance(loaded, jobId, {
            recipe: {
              path: request.recipe_path,
              sha256: request.recipe_sha256,
              name: preflight.recipe.name,
              checks: preflight.recipe.checks,
            },
            sources: gradingSources(partition.valid),
            checkers,
            mounts: partition.mounts,
            gradingEvidenceMount: partition.evidenceMount,
            gradingCredentialRoot,
          });
          const code = gradingExitCode(coverage.records);
          // A stop request can race with a command that has already published
          // complete grades. Preserve those semantic results; cancellation is
          // terminal only when the grading service actually published a
          // cancelled grade record.
          const cancelled = coverage.records.some(
            (grade) => grade.status === 'cancelled',
          );
          markGradingTerminal(
            loaded,
            jobId,
            cancelled ? 'cancelled' : 'done',
            cancelled ? 130 : code,
            cancelled ? 'cancelled' : 'grading command completed',
            gradeDirs,
            dispatch,
          );
        } else {
          const cancelled = current.status === 'stopping';
          const status = cancelled
            ? 'lost'
            : launchResult.status === 0
              ? 'lost'
              : 'failed';
          markGradingTerminal(
            loaded,
            jobId,
            status,
            cancelled ? 130 : launchResult.status,
            cancelled
              ? 'cancelled signal sent but terminal grade artifact was not observed'
              : status === 'lost'
                ? 'grading command exited before terminal grade artifacts'
                : `grading command exited ${launchResult.status}`,
            gradeDirs,
            dispatch,
          );
        }
        // Repo synchronization and dependency installation are shared mutable
        // lifecycle work. Verify the managed checkouts after the grading process
        // has settled, just as the subject worker does; a dirty tree quarantines
        // the job even when the child emitted a seemingly valid grade.
        const postflightError = postflightDirtyCheck(
          loaded,
          jobId,
          gradingRunner,
        );
        if (postflightError !== null) throw postflightError;
      },
      cleanupGradingResources,
    );
  } catch (error: unknown) {
    const stable =
      error instanceof ApplianceError
        ? error
        : new ApplianceError(
            'config_invalid',
            'grading-worker',
            error instanceof Error ? error.message : String(error),
          );
    try {
      updateJob(loaded, jobId, (current) => {
        if (isTerminalGradingStatus(current.status)) return current;
        return {
          ...current,
          status: 'failed',
          finished_at: new Date().toISOString(),
          result: { exit_code: 1, summary: stable.message },
          error: {
            code: stable.code,
            step: stable.step,
            message: stable.message,
          },
        };
      });
    } catch {}
    workerError = stable;
  }

  if (workerError !== null) {
    throw workerError;
  }
}
