import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readPinnedNoFollowFile } from '../appliance/credential-scope.ts';
import { assertRealDirNoFollow } from '../appliance/safe-fs.ts';
import {
  CredentialScopeSchema,
  type GradingCredentialScope,
  type GradingEvidenceManifest,
  GradingEvidenceManifestSchema,
} from '../appliance/types.ts';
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
import {
  assertContainedDirectoryPath,
  assertLogicalEvidence,
  copyRegularFiles,
  evidenceDigest,
} from './files.ts';
import {
  type GauntletCheckExecution,
  type GradingStopCause,
  type RoleRecordStore,
  requireAssessmentContract,
  resolveGauntletLauncher,
  runGauntletCheck,
} from './gauntlet.ts';
import {
  authenticateRetainedInputSource,
  prepareRetainedInput,
  type RetainedSourceContextBinding,
  RetainedSourceContextBindingSchema,
} from './input.ts';
import { readAuthenticatedSourceFile } from './legacy-input.ts';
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
  /** Grading-only frozen scope and private JSON transport directory. */
  gradingCredentialScope?: GradingCredentialScope;
  gradingCredentialsDir?: string;
  /** Runtime-only normalized evidence mirror mounted read-only by the
   * grading appliance. Its manifest is private supervisor control data. */
  gradingEvidence?: GradingEvidenceBinding;
  /** The validated invocation-wide manifest and source selection. */
  gradingEvidenceManifest?: GradingEvidenceManifest;
  gradingEvidenceSourcePaths?: readonly string[];
  /** Set only for an appliance grading container. */
  gradingContainer?: boolean;
  initialGauntlet?: {
    roleStore: RoleRecordStore;
    outputDir: string;
    /** Preserve the normal runner's pre-service assessment allowance. */
    deadlineMs?: number;
    /** Preserve the normal runner's exact Gauntlet duration spelling. */
    maxTime?: string;
    /** Preserve the normal runner's explicit result-publication allowance. */
    reportGrace?: string;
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

export type GradingEvidenceBinding = {
  readonly root: string;
  readonly manifestPath?: string;
};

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

const GRADING_CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseGradingScope(
  scope: GradingCredentialScope,
): GradingCredentialScope {
  const parsed = CredentialScopeSchema.parse(scope);
  if (parsed.kind !== 'grading') {
    throw new Error(
      `grading credential transport requires a grading scope, got ${parsed.kind}`,
    );
  }
  return parsed;
}

/**
 * Read one checker projection from the private grading transport.  The
 * caller supplies the frozen scope, so a checker cannot select a different
 * file by inventing an ID.  Descriptor-relative no-follow reads ensure a
 * replacement file or intermediate symlink is refused before its bytes are
 * parsed.  The directory path is runtime-only and is never placed in a
 * CheckerInput or passed through the checker environment.
 */
export function readGradingCredentialEnvironment(args: {
  directory: string;
  scope: GradingCredentialScope;
  checkId: string;
}): Record<string, string> {
  if (!/^\//.test(args.directory) || args.directory.includes('\0')) {
    throw new Error('grading credential transport directory must be absolute');
  }
  const scope = parseGradingScope(args.scope);
  if (!GRADING_CHECK_ID.test(args.checkId)) {
    throw new Error(
      `grading checker id is not a safe credential transport filename: ${args.checkId}`,
    );
  }
  const selected = scope.checks.filter(
    (check) => check.check_id === args.checkId,
  );
  if (selected.length !== 1) {
    throw new Error(
      `grading credential transport is not bound to frozen checker '${args.checkId}'`,
    );
  }
  const check = selected[0];
  if (check === undefined) {
    throw new Error(
      `grading credential transport is not bound to frozen checker '${args.checkId}'`,
    );
  }
  if (check.credential === null) return {};
  const body = readPinnedNoFollowFile(
    args.directory,
    [`${args.checkId}.json`],
    `grading checker credential ${args.checkId}`,
    true,
  );
  if (body === null) {
    throw new Error(
      `grading checker credential transport is missing for '${args.checkId}'`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(
      `grading checker credential transport is not valid JSON for '${args.checkId}'`,
    );
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !Object.hasOwn(parsed, 'QUORUM_CHECK_API_KEY') ||
    typeof (parsed as Record<string, unknown>)['QUORUM_CHECK_API_KEY'] !==
      'string' ||
    (parsed as Record<string, unknown>)['QUORUM_CHECK_API_KEY'] === ''
  ) {
    throw new Error(
      `grading checker credential transport has an invalid environment map for '${args.checkId}'`,
    );
  }
  return {
    QUORUM_CHECK_API_KEY: (parsed as Record<string, string>)[
      'QUORUM_CHECK_API_KEY'
    ] as string,
  };
}

// Short alias for internal appliance callers and tests. Keep the longer
// exported name as the descriptive API for external adapters.
export const readGradingCredentialEnv = readGradingCredentialEnvironment;

const GRADING_EVIDENCE_MANIFEST_NAME = 'manifest.json';

function gradingEvidenceFault(messageText: string): Error {
  return new Error(`grading evidence mirror: ${messageText}`);
}

function assertGradingEvidenceRoot(root: string): string {
  if (!isAbsolute(root) || root.includes('\0')) {
    throw gradingEvidenceFault(
      `mirror root must be an absolute path without NUL: ${root}`,
    );
  }
  try {
    // Check every existing component, including ancestors, without allowing
    // a symlink alias to redirect the supervisor's mirror root.
    assertRealDirNoFollow(root, 'grading evidence mirror root');
  } catch (error: unknown) {
    throw gradingEvidenceFault(
      `mirror root is not a real no-follow directory: ${message(error)}`,
    );
  }
  return resolve(root);
}

function assertManifestSourcePath(path: string): void {
  if (!isAbsolute(path) || path.includes('\0') || resolve(path) !== path) {
    throw gradingEvidenceFault(
      `manifest source_path must be the exact normalized absolute selection: ${path}`,
    );
  }
}

function validateGradingEvidenceManifestEntries(
  root: string,
  manifest: GradingEvidenceManifest,
): GradingEvidenceManifest {
  const sourcePaths = new Set<string>();
  const evidencePaths = new Set<string>();
  for (const entry of manifest.inputs) {
    assertManifestSourcePath(entry.source_path);
    if (sourcePaths.has(entry.source_path)) {
      throw gradingEvidenceFault(
        `manifest has duplicate source_path ${entry.source_path}`,
      );
    }
    if (evidencePaths.has(entry.evidence_path)) {
      throw gradingEvidenceFault(
        `manifest has duplicate evidence_path ${entry.evidence_path}`,
      );
    }
    sourcePaths.add(entry.source_path);
    evidencePaths.add(entry.evidence_path);
    // Validate the complete relative path with descriptor-safe traversal now,
    // before a caller can use the manifest as a checker root.
    try {
      assertContainedDirectoryPath(root, entry.evidence_path);
    } catch (error: unknown) {
      throw gradingEvidenceFault(message(error));
    }
  }
  return manifest;
}

/** Read and validate the private manifest at the fixed mirror root. */
export function readGradingEvidenceManifest(
  binding: GradingEvidenceBinding,
): GradingEvidenceManifest {
  const root = assertGradingEvidenceRoot(binding.root);
  const manifestPath = resolve(
    binding.manifestPath ?? join(root, GRADING_EVIDENCE_MANIFEST_NAME),
  );
  if (manifestPath !== join(root, GRADING_EVIDENCE_MANIFEST_NAME)) {
    throw gradingEvidenceFault(
      'manifest path must be manifest.json directly under the mirror root',
    );
  }
  const body = readPinnedNoFollowFile(
    root,
    [GRADING_EVIDENCE_MANIFEST_NAME],
    'grading evidence manifest',
    true,
  );
  if (body === null) {
    throw gradingEvidenceFault('manifest.json is missing');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw gradingEvidenceFault('manifest.json is not valid JSON');
  }
  let manifest: GradingEvidenceManifest;
  try {
    manifest = GradingEvidenceManifestSchema.parse(parsed);
  } catch (error: unknown) {
    throw gradingEvidenceFault(
      `manifest.json has an invalid shape: ${message(error)}`,
    );
  }
  return validateGradingEvidenceManifestEntries(root, manifest);
}

/**
 * Validate that a private mirror manifest covers exactly the selected source
 * paths. This check is independent of source preparation and therefore can
 * refuse an appliance invocation before any checker contract or provider
 * process is launched.
 */
export function validateGradingEvidenceManifest(args: {
  readonly root: string;
  readonly manifestPath?: string;
  readonly sourcePaths: readonly string[];
}): GradingEvidenceManifest {
  const manifest = readGradingEvidenceManifest(args);
  const selected = args.sourcePaths.map((path) => {
    assertManifestSourcePath(path);
    return path;
  });
  assertExactManifestCoverage(manifest, selected);
  return manifest;
}

function assertExactManifestCoverage(
  manifest: GradingEvidenceManifest,
  selected: readonly string[],
): void {
  const normalized = selected.map((path) => {
    assertManifestSourcePath(path);
    return path;
  });
  if (new Set(normalized).size !== normalized.length) {
    throw gradingEvidenceFault('selected source paths contain duplicates');
  }
  const actual = manifest.inputs.map((entry) => entry.source_path);
  if (
    actual.length !== normalized.length ||
    actual.some((sourcePath) => !normalized.includes(sourcePath))
  ) {
    throw gradingEvidenceFault(
      'manifest source coverage does not exactly match selected sources',
    );
  }
}

function manifestBindingSignature(manifest: GradingEvidenceManifest): string {
  return JSON.stringify({
    schema_version: manifest.schema_version,
    inputs: [...manifest.inputs]
      .sort((left, right) =>
        left.source_path < right.source_path
          ? -1
          : left.source_path > right.source_path
            ? 1
            : 0,
      )
      .map((entry) => ({
        source_path: entry.source_path,
        evidence_path: entry.evidence_path,
        sha256: entry.sha256,
        source_context_path: entry.source_context_path,
        source_context_sha256: entry.source_context_sha256,
      })),
  });
}

function assertManifestBindingUnchanged(
  expected: GradingEvidenceManifest,
  observed: GradingEvidenceManifest,
): void {
  if (
    manifestBindingSignature(expected) !== manifestBindingSignature(observed)
  ) {
    throw gradingEvidenceFault('manifest binding changed during grading');
  }
}

/** Verify one prepared durable snapshot against its read-only mirror entry. */
export function verifyGradingEvidenceMirror(args: {
  readonly binding: GradingEvidenceBinding;
  readonly sourcePath: string;
  readonly input: GradingInput;
  readonly manifest?: GradingEvidenceManifest;
  readonly sourcePaths?: readonly string[];
}): string {
  const root = assertGradingEvidenceRoot(args.binding.root);
  const sourcePaths = args.sourcePaths ?? [args.sourcePath];
  const observed = validateGradingEvidenceManifest({
    ...args.binding,
    sourcePaths,
  });
  const manifest =
    args.manifest === undefined
      ? observed
      : (() => {
          const parsed = validateGradingEvidenceManifestEntries(
            root,
            GradingEvidenceManifestSchema.parse(args.manifest),
          );
          assertExactManifestCoverage(parsed, sourcePaths);
          assertManifestBindingUnchanged(parsed, observed);
          return observed;
        })();
  const entry = manifest.inputs.find(
    (candidate) => candidate.source_path === args.sourcePath,
  );
  if (entry === undefined) {
    throw gradingEvidenceFault(
      `manifest has no entry for selected source ${args.sourcePath}`,
    );
  }
  let evidenceRoot: string;
  try {
    evidenceRoot = assertContainedDirectoryPath(root, entry.evidence_path);
  } catch (error: unknown) {
    throw gradingEvidenceFault(message(error));
  }
  try {
    // The mirror must carry the same full logical inventory and bytes as the
    // ordinary grade snapshot. assertLogicalEvidence rereads every file and
    // rejects symlinks, special files, and index drift.
    assertLogicalEvidence(evidenceRoot, args.input.files);
  } catch (error: unknown) {
    throw gradingEvidenceFault(
      `mirror inventory does not match ${args.sourcePath}: ${message(error)}`,
    );
  }
  const digest = evidenceDigest(args.input.files);
  if (args.input.sha256 !== digest || entry.sha256 !== digest) {
    throw gradingEvidenceFault(
      `mirror digest does not match ${args.sourcePath}`,
    );
  }
  return evidenceRoot;
}

function environmentForCheck(
  runtime: GradeRuntime,
  check: RecipeCheck,
  implementation: CheckerImplementation | undefined,
): Record<string, string> {
  const environment = { ...runtime.envForCheck(check) };
  const scope = runtime.gradingCredentialScope;
  // These values are supervisor controls for the parent grading process. They
  // are never checker configuration, even for compatibility callers that do
  // not provide a frozen grading scope.
  for (const name of [
    'QUORUM_GRADING_CREDENTIALS_DIR',
    'QUORUM_GRADING_CONTAINER',
    'QUORUM_GRADING_EVIDENCE_MANIFEST',
    'QUORUM_GRADING_SCOPE_B64',
  ]) {
    delete environment[name];
  }
  if (scope !== undefined) {
    // A caller may provide a broad inherited environment, but grading
    // checkers receive only ordinary runtime settings plus their own selected
    // JSON projection. Remove provider credentials and supervisor controls
    // before adding the one in-memory checker key below.
    for (const name of Object.keys(environment)) {
      if (SECRET_NAME.test(name)) delete environment[name];
    }
    for (const name of [
      'ANTHROPIC_BASE_URL',
      'OPENAI_BASE_URL',
      'GEMINI_API_BASE_URL',
      'AWS_REGION',
      'AWS_DEFAULT_REGION',
    ]) {
      delete environment[name];
    }
  }
  const directory = runtime.gradingCredentialsDir;
  if (scope === undefined) {
    if (directory !== undefined) {
      throw new Error(
        'grading credential transport directory requires a frozen grading scope',
      );
    }
    return environment;
  }
  const hasMaterial = scope.checks.some(
    (candidate) => candidate.credential !== null,
  );
  if (hasMaterial && directory === undefined) {
    throw new Error(
      'frozen grading scope requests credential material but no private transport directory was supplied',
    );
  }
  if (!hasMaterial && directory !== undefined) {
    throw new Error(
      'credential-free grading scope must omit the private transport directory',
    );
  }
  if (directory === undefined) return environment;
  const projected = readGradingCredentialEnvironment({
    directory,
    scope,
    checkId: check.id,
  });
  Object.assign(environment, projected);
  // The shared transport intentionally uses QUORUM_CHECK_API_KEY. Gauntlet's
  // adapter consumes its established Anthropic name, so this private mapping
  // is made in memory and never persisted or forwarded as a directory path.
  if (implementation?.kind === 'gauntlet-assess') {
    environment['ANTHROPIC_API_KEY'] = projected[
      'QUORUM_CHECK_API_KEY'
    ] as string;
    const selected = scope.checks.find(
      (candidate) => candidate.check_id === check.id,
    );
    if (selected?.endpoint !== null && selected?.endpoint !== undefined) {
      environment['ANTHROPIC_BASE_URL'] = selected.endpoint;
    }
  }
  return environment;
}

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
  for (const id of ids) {
    const criterion = byId.get(id);
    if (criterion === undefined)
      throw new Error(`unknown rubric criterion: ${id}`);
  }
  const assigned = new Set(ids);
  return rubric.criteria.filter((criterion) =>
    assigned.has(criterion.criterion_id),
  );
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

/**
 * Publish one admission refusal using the same allocator/request freezing and
 * terminal publication path as ordinary retained grading. Appliance workers
 * use this for a source that cannot be normalized before a read-only mirror is
 * available; callers must pass the already captured recipe/source facts and
 * must not retry preparation through this helper.
 */
export function publishGradingRefusal(
  allocation: GradeAllocation,
  error: string,
  metadata: Parameters<typeof refusal>[2] = {},
): GradeRecord {
  return refusal(allocation, error, metadata);
}

export const publishRetainedGradingRefusal = publishGradingRefusal;

function retainedRubric(
  runPath: string,
  input: GradingInput,
  sourceContext?: RetainedSourceContextBinding,
): Rubric {
  if (input.source.mode !== 'conversation') {
    throw new Error(
      "recipe rubric 'retained' requires a retained conversation rubric; provide an explicit rubric for a legacy source",
    );
  }
  // The conversation adapter authenticates and copies the evidence snapshot;
  // read the admitted source rubric through the same pinned boundary so a
  // post-authentication replacement cannot silently change the selected card.
  const source = authenticateRetainedInputSource(runPath, sourceContext);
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

function gradingScopeForRecipe(
  scope: GradingCredentialScope,
  recipe: Recipe,
): GradingCredentialScope {
  const parsed = parseGradingScope(scope);
  const recipeIds = recipe.checks.map((check) => check.id);
  const scopeIds = parsed.checks.map((check) => check.check_id);
  if (
    recipeIds.length !== scopeIds.length ||
    recipeIds.some((id) => !scopeIds.includes(id))
  ) {
    throw new Error(
      'grading credential scope check coverage does not match the frozen recipe',
    );
  }
  for (const check of recipe.checks) {
    const selected = parsed.checks.find(
      (candidate) => candidate.check_id === check.id,
    );
    if (selected === undefined) {
      throw new Error(
        `grading credential scope has no frozen entry for checker ${check.id}`,
      );
    }
    if ((check.credential ?? null) !== selected.credential) {
      throw new Error(
        `grading credential scope selection changed for checker ${check.id}`,
      );
    }
    if (
      selected.credential !== null &&
      check.checker === 'gauntlet-assess' &&
      selected.api !== 'anthropic' &&
      selected.api !== 'mantle'
    ) {
      throw new Error(
        `unsupported Gauntlet grading credential route ${selected.api}/${check.id}`,
      );
    }
  }
  return parsed;
}

function gradingConnectionForCheck(
  scope: GradingCredentialScope,
  check: RecipeCheck,
): Connection | null {
  const selected = scope.checks.find(
    (candidate) => candidate.check_id === check.id,
  );
  if (selected === undefined) {
    throw new Error(
      `grading credential scope has no frozen entry for checker ${check.id}`,
    );
  }
  if (selected.credential === null) return null;
  if (selected.api === null || selected.model === null) {
    throw new Error(
      `credentialed grading checker ${check.id} has incomplete frozen connection metadata`,
    );
  }
  return {
    model: selected.model,
    api: selected.api,
    endpoint: selected.endpoint,
  };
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
  gradingScope: GradingCredentialScope | undefined,
  sourceContext?: RetainedSourceContextBinding,
): PreparedRuntime {
  let input: GradingInput | null = null;
  let rubric: Rubric | null = explicitRubric;
  const environments = new Map<string, Record<string, string>>();
  const connections = new Map<string, Connection | null>();
  const implementations: CheckerImplementation[] = [];
  try {
    input = prepareRetainedInput(runPath, allocation, sourceContext);
    rubric =
      recipe.rubric === 'retained'
        ? retainedRubric(runPath, input, sourceContext)
        : explicitRubric;
    if (rubric === null)
      throw new Error('grading recipe did not select a rubric');
    validateAssignments(recipe, rubric);

    const checkedGradingScope =
      gradingScope === undefined
        ? undefined
        : gradingScopeForRecipe(gradingScope, recipe);

    for (const check of recipe.checks) {
      const projected =
        checkedGradingScope === undefined
          ? (() => {
              const credential =
                check.credential === undefined
                  ? null
                  : (credentials[check.credential] ?? null);
              if (check.credential !== undefined && credential === null) {
                throw new Error(
                  `checker credential '${check.credential}' is not configured`,
                );
              }
              return projectCheckerCredential({
                credential,
                checker:
                  check.checker === 'gauntlet-assess'
                    ? 'gauntlet-assess'
                    : 'executable',
                sourceEnv: envSnapshot(),
              });
            })()
          : {
              // Grading material is read from the private JSON transport at
              // execution time. No secret value enters the prepared request
              // or the implementation identity calculation.
              env: {},
              connection: gradingConnectionForCheck(checkedGradingScope, check),
            };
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
  if (initial.reportGrace !== undefined) {
    const reportGraceMs = durationMilliseconds(initial.reportGrace);
    if (
      reportGraceMs === null ||
      reportGraceMs <= 0 ||
      timeoutMs <= reportGraceMs + 5_000
    ) {
      throw new Error(
        'initial Gauntlet timeout must exceed report grace plus the publication reserve',
      );
    }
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
      environment = environmentForCheck(runtime, check, implementation);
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
  // Refuse an invalid appliance boundary before freezing, probing, or
  // launching any checker. The durable input and the private mirror are both
  // supervisor-owned inputs and must already be authenticated here.
  if (
    runtime.gradingContainer === true &&
    runtime.gradingEvidence === undefined
  ) {
    throw new Error(
      'grading container mode requires a read-only normalized evidence mirror',
    );
  }
  if (
    runtime.gradingEvidence !== undefined &&
    runtime.gradingContainer !== true
  ) {
    throw new Error(
      'grading evidence mirror is valid only in explicit grading container mode',
    );
  }
  assertLogicalEvidence(prepared.input.root, prepared.input.files);
  const gradingEvidenceSourcePaths = runtime.gradingEvidenceSourcePaths ?? [
    prepared.allocation.sourcePath,
  ];
  let gradingEvidenceManifest: GradingEvidenceManifest | undefined;
  if (runtime.gradingEvidence !== undefined) {
    const observedManifest = validateGradingEvidenceManifest({
      ...runtime.gradingEvidence,
      sourcePaths: gradingEvidenceSourcePaths,
    });
    if (runtime.gradingEvidenceManifest !== undefined) {
      assertManifestBindingUnchanged(
        runtime.gradingEvidenceManifest,
        observedManifest,
      );
    }
    // Bind the checker to the manifest actually observed immediately before
    // admission. A caller-provided copy is only an assertion of that binding;
    // it never replaces the no-follow reread of supervisor state.
    gradingEvidenceManifest = observedManifest;
    verifyGradingEvidenceMirror({
      binding: runtime.gradingEvidence,
      sourcePath: prepared.allocation.sourcePath,
      input: prepared.input,
      manifest: gradingEvidenceManifest,
      sourcePaths: gradingEvidenceSourcePaths,
    });
  }
  const admission =
    runtime.admission ?? (await admitPreparedGrade(prepared, runtime));
  const frozen = admission.prepared;
  const requestSha = admission.requestSha;
  const createdAt = admission.createdAt;
  const checkerEvidenceRoot =
    runtime.gradingEvidence === undefined
      ? frozen.input.root
      : verifyGradingEvidenceMirror({
          binding: runtime.gradingEvidence,
          sourcePath: frozen.allocation.sourcePath,
          input: frozen.input,
          ...(gradingEvidenceManifest === undefined
            ? {}
            : { manifest: gradingEvidenceManifest }),
          sourcePaths: gradingEvidenceSourcePaths,
        });
  // Keep the durable grade snapshot under its allocation, while checking it
  // before any checker launch. The read-only mirror is independently checked
  // above and is the root advertised to checker children.
  assertLogicalEvidence(frozen.input.root, frozen.input.files);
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
      const environment = environmentForCheck(runtime, check, implementation);
      const connection = runtime.connectionForCheck(check);
      if (!sameConnection(connection, expectedConnection ?? null)) {
        throw new Error(`runtime checker connection changed for ${check.id}`);
      }
      const input: CheckerInput = {
        schema_version: 1,
        invocation_id: `${frozen.allocation.gradeId}-${check.id}`,
        check_id: check.id,
        evidence_root: checkerEvidenceRoot,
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
                  ...(runtime.initialGauntlet.reportGrace === undefined
                    ? {}
                    : { reportGrace: runtime.initialGauntlet.reportGrace }),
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
      if (runtime.gradingEvidence !== undefined) {
        const postManifest = validateGradingEvidenceManifest({
          ...runtime.gradingEvidence,
          sourcePaths: gradingEvidenceSourcePaths,
        });
        if (gradingEvidenceManifest !== undefined) {
          assertManifestBindingUnchanged(gradingEvidenceManifest, postManifest);
        }
        verifyGradingEvidenceMirror({
          binding: runtime.gradingEvidence,
          sourcePath: frozen.allocation.sourcePath,
          input: frozen.input,
          manifest: postManifest,
          sourcePaths: gradingEvidenceSourcePaths,
        });
      }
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
  gradingCredentialScope?: GradingCredentialScope;
  gradingCredentialsDir?: string;
  gradingEvidence?: GradingEvidenceBinding;
  gradingContainer?: boolean;
}): Promise<GradeRecord[]> {
  const selected = args.runPaths.map((path) => resolve(path));
  if (selected.length === 0)
    throw new Error('at least one retained run path is required');
  const gradingScope =
    args.gradingCredentialScope === undefined
      ? undefined
      : parseGradingScope(args.gradingCredentialScope);
  if (args.gradingContainer === true && args.gradingEvidence === undefined) {
    throw new Error(
      'grading container mode requires a read-only normalized evidence mirror',
    );
  }
  if (args.gradingEvidence !== undefined && args.gradingContainer !== true) {
    throw new Error(
      'grading evidence mirror is valid only in explicit grading container mode',
    );
  }
  let gradingManifest: GradingEvidenceManifest | undefined;
  let gradingManifestError: string | null = null;
  if (args.gradingEvidence !== undefined) {
    try {
      gradingManifest = validateGradingEvidenceManifest({
        ...args.gradingEvidence,
        sourcePaths: selected,
      });
    } catch (error: unknown) {
      gradingManifestError = message(error);
    }
  }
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
  if (
    gradingScope === undefined &&
    recipe?.checks.some((check) => check.credential !== undefined)
  ) {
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
    if (gradingManifestError !== null) {
      grades[index] = refusal(allocation, gradingManifestError, {
        recipe,
        recipePath: resolve(args.recipePath),
        recipeBytes,
      });
      continue;
    }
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
      const manifestEntry = gradingManifest?.inputs.find(
        (entry) => entry.source_path === runPath,
      );
      const sourceContext =
        manifestEntry?.source_context_path === undefined ||
        manifestEntry.source_context_sha256 === undefined
          ? undefined
          : RetainedSourceContextBindingSchema.parse({
              path: manifestEntry.source_context_path,
              sha256: manifestEntry.source_context_sha256,
            });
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
        gradingScope,
        sourceContext,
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
    ...(gradingScope === undefined
      ? {}
      : { gradingCredentialScope: gradingScope }),
    ...(args.gradingCredentialsDir === undefined
      ? {}
      : { gradingCredentialsDir: args.gradingCredentialsDir }),
    ...(args.gradingEvidence === undefined
      ? {}
      : { gradingEvidence: args.gradingEvidence }),
    ...(gradingManifest === undefined
      ? {}
      : { gradingEvidenceManifest: gradingManifest }),
    ...(args.gradingEvidence === undefined
      ? {}
      : { gradingEvidenceSourcePaths: [...selected] }),
    ...(args.gradingContainer === undefined
      ? {}
      : { gradingContainer: args.gradingContainer }),
  });
  try {
    for (const [index, item] of prepared.entries()) {
      if (item === null) continue;
      try {
        if (args.gradingEvidence !== undefined) {
          verifyGradingEvidenceMirror({
            binding: args.gradingEvidence,
            sourcePath: item.prepared.allocation.sourcePath,
            input: item.prepared.input,
            sourcePaths: selected,
            ...(gradingManifest === undefined
              ? {}
              : { manifest: gradingManifest }),
          });
        }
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
