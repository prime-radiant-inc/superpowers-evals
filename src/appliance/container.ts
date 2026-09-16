import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { CommandResult, CommandRunner } from '../agents/command-runner.ts';
import type { CredentialScope } from '../credentials/scope.ts';
import { credentialScopeForSelection } from '../credentials/scope.ts';
import {
  type ActiveCredentialMaterial,
  activateScopedCredentialMaterial,
  assertCredentialBundleBoundary,
  assertScopedCredentialStateBoundary,
  discardStagedCredentialMaterial,
  type ProjectedAuthMount,
  readPinnedNoFollowFile,
  recoverScopedCredentialActivation,
  retireScopedCredentialMaterial,
  type StagedCredentialMaterial,
} from './credential-scope.ts';
import { ApplianceError, type ApplianceErrorCode } from './errors.ts';
import { assertRealDirNoFollow } from './safe-fs.ts';
import {
  CredentialScopeSchema,
  type GradingCredentialScope,
  GradingCredentialScopeSchema,
  type GradingEvidenceMount,
  GradingEvidenceMountSchema,
  type GradingMounts,
  GradingMountsSchema,
  type JobContainerEvidence,
  type JobRecord,
  type LoadedApplianceConfig,
  type LoadedApplianceStateConfig,
  ProcessGroupIdSchema,
} from './types.ts';

export type { GradingEvidenceMount } from './types.ts';

type ContainerState = 'missing' | 'stopped' | 'running';

export interface ContainerIdentity {
  readonly id: string | null;
  readonly image_id: string | null;
}

function commandSummary(result: {
  status: number | null;
  stdout: string;
  stderr: string;
}): string {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  return [
    `status=${result.status ?? 'null'}`,
    `stdout=${stdout === '' ? '<empty>' : stdout}`,
    `stderr=${stderr === '' ? '<empty>' : stderr}`,
  ].join(' ');
}

function requireContainerCommand(
  result: { status: number | null; stdout: string; stderr: string },
  code: ApplianceErrorCode,
  action: string,
): void {
  if (result.status !== 0) {
    throw new ApplianceError(
      code,
      'container',
      `${action}: ${commandSummary(result)}`,
    );
  }
}

export function evalsContainerPath(loaded: LoadedApplianceStateConfig): string {
  return join(loaded.config.evals.path, 'scripts/evals-container');
}

export function buildContainerArgs(
  loaded: LoadedApplianceStateConfig,
): string[] {
  return [
    '--name',
    loaded.config.container.name,
    '--gauntlet-root',
    loaded.config.gauntlet.path,
    'build',
  ];
}

export function downContainerArgs(
  loaded: LoadedApplianceStateConfig,
): string[] {
  return ['--name', loaded.config.container.name, 'down'];
}

// Name-only wrapper invocation: no bundle env-file or auth mounts ride the
// status subcommand, so structural callers (doctor's probe) may use it.
export function statusContainerArgs(
  loaded: LoadedApplianceStateConfig,
): string[] {
  return ['--name', loaded.config.container.name, 'status'];
}

export function buildContainer(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
): void {
  const result = runner.run(
    evalsContainerPath(loaded),
    buildContainerArgs(loaded),
  );
  requireContainerCommand(result, 'image_build_failed', 'image build failed');
}

export function downContainer(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
): void {
  const result = runner.run(
    evalsContainerPath(loaded),
    downContainerArgs(loaded),
  );
  requireContainerCommand(
    result,
    'container_recreate_required',
    'container down failed',
  );
}

export function inspectContainerState(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
): ContainerState {
  const result = runner.run(
    evalsContainerPath(loaded),
    statusContainerArgs(loaded),
  );
  requireContainerCommand(
    result,
    'container_unhealthy',
    'container status failed',
  );
  if (result.stdout.includes('exists, running')) {
    return 'running';
  }
  if (result.stdout.includes('exists, stopped')) {
    return 'stopped';
  }
  if (result.stdout.includes('missing')) {
    return 'missing';
  }
  throw new ApplianceError(
    'container_unhealthy',
    'container',
    `container status is unknown: ${commandSummary(result)}`,
  );
}

function stringField(record: unknown, key: string): string | null {
  if (typeof record === 'object' && record !== null) {
    const value = (record as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : null;
  }
  return null;
}

export function inspectContainerIdentity(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
): ContainerIdentity {
  const result = runner.run('docker', [
    'container',
    'inspect',
    loaded.config.container.name,
  ]);
  if (result.status !== 0) {
    return { id: null, image_id: null };
  }
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    const record = Array.isArray(parsed) ? parsed[0] : parsed;
    return {
      id: stringField(record, 'Id'),
      image_id: stringField(record, 'Image') ?? stringField(record, 'ImageID'),
    };
  } catch {
    return { id: null, image_id: null };
  }
}

export interface RecordedContainerIdentity {
  readonly name: string;
  readonly id: string;
}

export type RecordedLifecycleOperation =
  | 'probe-process-group'
  | 'interrupt-process-group';

function recordedLifecycleFault(message: string): ApplianceError {
  return new ApplianceError('config_invalid', 'container', message);
}

/**
 * The closed lifecycle seam for containers RECORDED on a job: probe or
 * interrupt one in-container process group, targeting the immutable recorded
 * container ID directly with exactly one fixed `docker exec`. It never rides
 * the wrapper's full-bundle argument path — no env-file, no auth mounts, no
 * arbitrary command, environment, mount, scope, or bundle path can reach it.
 *
 * Validation happens BEFORE any runner call: the recorded id must be
 * nonblank, the recorded name must equal the configured container name, the
 * process group id must be a safe integer > 1 (repeating JobProcessSchema's
 * check at this boundary), and the operation switch is runtime-exhaustive.
 * The configured name is then inspected and the current container ID must
 * equal the recorded ID — a replacement container is a typed refusal after
 * inspect, with no exec (liveness callers report lost; cancellation sends no
 * signal). Host-side process group handling lives elsewhere and is
 * unchanged.
 */
export function runRecordedContainerLifecycle(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
  identity: RecordedContainerIdentity,
  operation: RecordedLifecycleOperation,
  processGroupId: number,
): CommandResult {
  if (identity.id.trim() === '') {
    throw recordedLifecycleFault(
      'recorded container id is blank; refusing to signal',
    );
  }
  if (identity.name !== loaded.config.container.name) {
    throw recordedLifecycleFault(
      `recorded container name '${identity.name}' does not match configured '${loaded.config.container.name}'`,
    );
  }
  if (
    !Number.isSafeInteger(processGroupId) ||
    processGroupId <= 1 ||
    !ProcessGroupIdSchema.safeParse(processGroupId).success
  ) {
    throw recordedLifecycleFault(
      `process group id must be a safe integer greater than 1, got: ${processGroupId}`,
    );
  }
  let signal: string;
  switch (operation) {
    case 'probe-process-group':
      signal = '-0';
      break;
    case 'interrupt-process-group':
      signal = '-INT';
      break;
    default:
      throw recordedLifecycleFault(
        `unknown recorded lifecycle operation: ${String(operation)}`,
      );
  }

  const current = inspectContainerIdentity(loaded, runner);
  if (current.id === null) {
    throw recordedLifecycleFault(
      `configured container '${identity.name}' is not inspectable; recorded container ${identity.id} is gone`,
    );
  }
  if (current.id !== identity.id) {
    throw recordedLifecycleFault(
      `configured container '${identity.name}' is a replacement (current id does not match the recorded id); refusing to signal it`,
    );
  }
  return runner.run('docker', [
    'exec',
    identity.id,
    'bash',
    '-c',
    `kill ${signal} -- -${processGroupId}`,
  ]);
}

// ---------------------------------------------------------------------------
// Scoped container primitives (F13). The full-bundle path they replaced is
// gone: what remains above is the name-only wrapper lifecycle (build, down,
// status, inspect) and the closed recorded-lifecycle seam, none of which can
// carry credential material. These offer no omission mode either — every
// lease carries an asserted scope, and the discriminated staged/active
// material is the sole scope authority at this boundary.

/**
 * The immutable identity of one scoped container generation: the configured
 * name, the container ID captured from `docker run` stdout (never a later
 * name lookup), and the asserted credential scope it was upped with. Scoped
 * exec always targets `id`.
 */
export interface ContainerLease {
  readonly name: string;
  readonly id: string;
  readonly imageId: string | null;
  readonly mountSignature: string;
  readonly credentialScope: CredentialScope;
}

function scopedContainerFault(message: string): ApplianceError {
  return new ApplianceError('config_invalid', 'container', message);
}

// Mirrors credential-scope's fixed slot layout. Activation re-validates the
// staging slot authoritatively, but reconciliation must refuse a displaced
// stage BEFORE the container is downed, so the fixed path is derived here
// too.
function fixedScopedSlot(
  loaded: LoadedApplianceConfig,
  slot: 'staging' | 'active',
): string {
  return join(fixedScopedRoot(loaded), slot);
}

// The whole scoped credential state namespace. Nothing under it may enter the
// container except the exact projections the asserted material names.
function fixedScopedRoot(loaded: LoadedApplianceConfig): string {
  return join(loaded.config.root, 'state', 'credentials-scoped');
}

const SCOPED_AGENT_ENV_FILE = 'agent.env';
const SCOPED_SUPERVISOR_ENV_FILE = 'supervisor.exec.env';

/**
 * The host path of the ACTIVE generation's supervisor exec env file. Valid
 * only after `reconcileScopedContainer` has activated LIVE material — that
 * call is what proves the file exists and belongs to this generation. It is
 * never mounted: it crosses into the container only as the host argument of
 * `docker exec --env-file` for the live Quorum process.
 */
export function activeSupervisorExecEnvFile(
  loaded: LoadedApplianceConfig,
): string {
  return join(fixedScopedSlot(loaded, 'active'), SCOPED_SUPERVISOR_ENV_FILE);
}
const SCOPED_AUTH_DIR = 'auth';
const CREDENTIAL_ENV_DESTINATION = '/run/evals/credentials.env';

// The container-side destination each projected auth mount name is mounted
// at (the wrapper deliberately maps kimi -> /auth/kimi-code).
const AUTH_MOUNT_DESTINATION: Readonly<
  Record<ProjectedAuthMount['name'], string>
> = {
  codex: '/auth/codex',
  gemini: '/auth/gemini',
  kimi: '/auth/kimi-code',
  pi: '/auth/pi',
};

const OAUTH_KIND_TO_MOUNT: Readonly<Record<string, string>> = {
  codex: 'codex',
  gemini: 'gemini',
  antigravity: 'gemini',
  kimi: 'kimi',
  pi: 'pi',
};

// The exact file set each OAuth projection kind stages under
// auth/<mount>/. Non-secret structure only: this is what binds a staged
// generation to its scope's own projector, so a same-mount cross-scope
// swap (gemini and antigravity share the 'gemini' mount name) cannot pass
// this boundary even though the mount names correspond.
const OAUTH_PROJECTED_FILES: Readonly<
  Record<string, { required: readonly string[]; optional: readonly string[] }>
> = {
  codex: { required: ['auth.json'], optional: [] },
  gemini: {
    required: ['google_accounts.json', 'oauth_creds.json'],
    optional: [],
  },
  antigravity: {
    required: ['antigravity-cli/antigravity-oauth-token'],
    optional: [],
  },
  kimi: {
    required: ['config.toml', 'credentials/kimi-code.json'],
    optional: ['oauth/kimi-code'],
  },
  pi: { required: ['agent/auth.json'], optional: [] },
};

// The complete non-secret shape of one asserted scope: schema version,
// discriminant, identity fields, agent env projections, gemini mode, and the
// oauth projector's own kind/mount/provider consistency. A scope that fails
// this check can never reach a runner call.
function requireScopeShape(label: string, scope: CredentialScope): void {
  if (scope.schemaVersion !== 1) {
    throw scopedContainerFault(
      `${label} has an unsupported schemaVersion: ${String(scope.schemaVersion)}`,
    );
  }
  // Runtime guard first: a cast scope may carry a kind outside the union.
  const kind = (scope as { kind: unknown }).kind;
  if (kind !== 'empty' && kind !== 'live' && kind !== 'grading') {
    throw scopedContainerFault(`${label} has an unknown kind: ${String(kind)}`);
  }
  if (scope.kind === 'empty') {
    if (
      scope.agent !== null ||
      scope.runtimeFamily !== null ||
      scope.credential !== null ||
      scope.geminiAuthType !== null ||
      scope.oauth !== null ||
      scope.agentEnv.length !== 0
    ) {
      throw scopedContainerFault(
        `${label} is an empty scope carrying live material fields`,
      );
    }
    return;
  }
  if (scope.kind === 'grading') {
    throw scopedContainerFault(
      `${label} grading scope must use grading container mounts, not the live scoped container path`,
    );
  }
  if (
    scope.agent === '' ||
    scope.runtimeFamily === '' ||
    scope.credential === ''
  ) {
    throw scopedContainerFault(
      `${label} is missing its agent, runtimeFamily, or credential identity`,
    );
  }
  for (const projection of scope.agentEnv) {
    if (projection.destinationName === '') {
      throw scopedContainerFault(
        `${label} has an agent env projection with no destination name`,
      );
    }
    if (projection.sourceNames.length === 0) {
      throw scopedContainerFault(
        `${label} agent env projection '${projection.destinationName}' has no source names`,
      );
    }
    for (const source of projection.sourceNames) {
      if (source === '') {
        throw scopedContainerFault(
          `${label} agent env projection '${projection.destinationName}' has a blank source name`,
        );
      }
    }
  }
  if (
    scope.geminiAuthType !== null &&
    scope.geminiAuthType !== 'gemini-api-key' &&
    scope.geminiAuthType !== 'oauth-personal'
  ) {
    throw scopedContainerFault(
      `${label} has an unknown geminiAuthType: ${String(scope.geminiAuthType)}`,
    );
  }
  if (scope.oauth !== null) {
    const mount = Object.hasOwn(OAUTH_KIND_TO_MOUNT, scope.oauth.kind)
      ? OAUTH_KIND_TO_MOUNT[scope.oauth.kind]
      : undefined;
    if (mount === undefined) {
      throw scopedContainerFault(
        `${label} has an unknown oauth projection kind: ${String(scope.oauth.kind)}`,
      );
    }
    if (scope.oauth.mountName !== mount) {
      throw scopedContainerFault(
        `${label} oauth kind '${scope.oauth.kind}' must use mount '${mount}', got '${String(scope.oauth.mountName)}'`,
      );
    }
    if (
      scope.oauth.kind === 'pi' &&
      (typeof scope.oauth.provider !== 'string' || scope.oauth.provider === '')
    ) {
      throw scopedContainerFault(
        `${label} pi oauth projection requires a nonempty provider`,
      );
    }
  }
}

// Every regular file under dir, as slash-separated relative paths, or null
// when dir is absent. Symlinks and non-regular entries are refusals: the
// projected tree must be exactly the real files the projector wrote.
function listProjectedTree(dir: string, label: string): string[] | null {
  const stats = lstatSync(dir, { throwIfNoEntry: false });
  if (stats === undefined) {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw scopedContainerFault(`${label} must be a real directory: ${dir}`);
  }
  const files: string[] = [];
  const walk = (path: string, rel: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const childPath = join(path, entry.name);
      if (entry.isSymbolicLink()) {
        throw scopedContainerFault(`${label} contains a symlink: ${childPath}`);
      }
      if (entry.isDirectory()) {
        walk(childPath, childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      } else {
        throw scopedContainerFault(
          `${label} contains a non-regular entry: ${childPath}`,
        );
      }
    }
  };
  walk(dir, '');
  return files.sort();
}

// Bind the staged/active generation's non-secret file structure to the
// asserted scope's own oauth projector: the projected auth tree must exist
// exactly when the scope projects oauth material, must contain every
// required file for the scope's kind, and must contain nothing else (beyond
// the kind's optional files).
function requireProjectedAuthTree(
  label: string,
  rootDir: string,
  scope: CredentialScope,
): void {
  const authDir = join(rootDir, SCOPED_AUTH_DIR);
  const oauth = scope.kind === 'live' ? scope.oauth : null;
  if (oauth === null) {
    if (listProjectedTree(authDir, `${label} projected auth tree`) !== null) {
      throw scopedContainerFault(
        `${label} carries a projected auth tree but its scope projects no oauth material`,
      );
    }
    return;
  }
  const actual = listProjectedTree(authDir, `${label} projected auth tree`);
  if (actual === null) {
    throw scopedContainerFault(`${label} is missing its projected auth tree`);
  }
  const spec = Object.hasOwn(OAUTH_PROJECTED_FILES, oauth.kind)
    ? OAUTH_PROJECTED_FILES[oauth.kind]
    : undefined;
  if (spec === undefined) {
    throw scopedContainerFault(
      `${label} has an unknown oauth projection kind: ${String(oauth.kind)}`,
    );
  }
  const expectedRel = (file: string): string => `${oauth.mountName}/${file}`;
  const allowed = new Set(
    [...spec.required, ...spec.optional].map((file) => expectedRel(file)),
  );
  for (const rel of actual) {
    if (!allowed.has(rel)) {
      throw scopedContainerFault(
        `${label} projected auth tree contains a file its scope does not project: ${rel}`,
      );
    }
  }
  for (const required of spec.required) {
    if (!actual.includes(expectedRel(required))) {
      throw scopedContainerFault(
        `${label} projected auth tree is missing its scope-required file: ${expectedRel(required)}`,
      );
    }
  }
}

// One NAME=VALUE agent env line. value is null when the line carries no
// '=' at all (such a line can never match an expected destination name).
interface AgentEnvLine {
  readonly name: string;
  readonly value: string | null;
}

function parseAgentEnvLine(line: string): AgentEnvLine {
  const eq = line.indexOf('=');
  if (eq === -1) {
    return { name: line, value: null };
  }
  return { name: line.slice(0, eq), value: line.slice(eq + 1) };
}

// Derive the shell value of one agent env entry, understanding the POSIX
// single-quoted form the staging projector writes (including its escaped-
// embedded-quote idiom). A bare token derives to itself; every other shape
// derives to its literal bytes, so only the exact canonical mode value ever
// compares equal.
function deriveAgentEnvValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replaceAll("'\\''", "'");
  }
  return raw;
}

// Complete scope-to-payload binding for a live generation, checked BEFORE
// any runner call so a relabeled scope object can never reach a container.
//
// 1. The scope must exactly equal the canonically rederived scope for its
//    own (agent, credential) pair from the evals corpus — so a same-shape
//    relabel (different agentEnv destinations, or a different pi provider)
//    fails even when every structural path/file check would pass.
// 2. The fixed agent.env must contain exactly the rederived destination
//    variable names, and — when the scope derives a gemini mode — a
//    GEMINI_AUTH_TYPE entry whose VALUE is exactly that mode — not merely a
//    plausible env file.
// 3. For a pi oauth projection, the projected agent/auth.json must hold
//    exactly the single canonical provider's own-property key, so a
//    same-path provider relabel fails.
// Reads use the Task 2 pinned no-follow seam; failures are typed and carry
// no secret values.
function requireScopeToPayloadBinding(
  loaded: LoadedApplianceConfig,
  label: string,
  material: {
    readonly kind: 'empty' | 'live';
    readonly credentialScope: CredentialScope;
    readonly agentEnvFile: string;
    readonly supervisorExecEnvFile: string | null;
    readonly authMounts: readonly ProjectedAuthMount[];
  },
  rootDir: string,
): void {
  if (material.kind !== 'live') {
    return;
  }
  const scope = material.credentialScope;
  if (scope.kind !== 'live') {
    return;
  }

  let canonical: ReturnType<typeof credentialScopeForSelection>;
  try {
    canonical = credentialScopeForSelection(loaded.config.evals.path, {
      agent: scope.agent,
      credential: scope.credential,
    });
  } catch (error) {
    throw scopedContainerFault(
      `${label} credential scope could not be rederived from the evals corpus for agent '${scope.agent}' credential '${scope.credential}' (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!credentialScopesEqual(scope, canonical)) {
    throw scopedContainerFault(
      `${label} credential scope does not match the scope canonically rederived from the evals corpus for agent '${scope.agent}' credential '${scope.credential}'`,
    );
  }

  // The fixed agent.env must carry exactly the rederived destination names
  // (and the derived gemini mode) — reading the pinned no-follow seam.
  const envBody = readPinnedNoFollowFile(
    rootDir,
    [SCOPED_AGENT_ENV_FILE],
    `${label} agent env file`,
    true,
  );
  if (envBody === null) {
    throw scopedContainerFault(
      `${label} agent env file is missing from its slot`,
    );
  }
  const lines = envBody.split('\n').filter((line) => line !== '');
  const parsedLines = lines.map(parseAgentEnvLine);
  const actualNames = parsedLines.map((entry) => entry.name);
  const expectedNames = [
    ...canonical.agentEnv.map((projection) => projection.destinationName),
    ...(canonical.geminiAuthType !== null ? ['GEMINI_AUTH_TYPE'] : []),
  ];
  const sameShape =
    lines.length === expectedNames.length &&
    actualNames.every((name, index) => name === expectedNames[index]);
  if (!sameShape) {
    throw scopedContainerFault(
      `${label} agent env file does not bind the canonically rederived destinations (expected: ${expectedNames.join(', ')})`,
    );
  }

  // Exact mode binding: when the canonical scope derives a gemini mode, the
  // FINAL agent.env line must carry exactly that value — the projector's
  // single-quoted form or the bare token both derive to it, anything else
  // fails. The mode entry's canonical position is last: the projector
  // appends it after every agentEnv projection, and expectedNames above
  // mirrors that, so the name binding pins the final line's name to
  // GEMINI_AUTH_TYPE. Position is load-bearing: a credential may project its
  // own value INTO GEMINI_AUTH_TYPE (api_key_env names it), putting two
  // assignments to that name in the file; the shell makes the last one
  // runtime-authoritative, and a first-match lookup would validate the
  // earlier projected assignment while a tampered final mode sails through.
  // When the canonical mode is null no mode entry is expected and no value
  // check applies (a GEMINI_AUTH_TYPE line can then only be an ordinary
  // projected destination, bound by name above). The refusal names the
  // variable and the selection, never the value — a tampered entry may
  // carry secret-shaped material.
  if (canonical.geminiAuthType !== null) {
    const modeLine = parsedLines[parsedLines.length - 1];
    if (
      modeLine === undefined ||
      modeLine.value === null ||
      deriveAgentEnvValue(modeLine.value) !== canonical.geminiAuthType
    ) {
      throw scopedContainerFault(
        `${label} agent env file GEMINI_AUTH_TYPE does not carry the mode canonically rederived for agent '${scope.agent}' credential '${scope.credential}'`,
      );
    }
  }

  const oauth = canonical.oauth;
  if (oauth !== null && oauth.kind === 'pi') {
    const raw = readPinnedNoFollowFile(
      rootDir,
      [SCOPED_AUTH_DIR, oauth.mountName, 'agent', 'auth.json'],
      `${label} pi agent auth`,
      true,
    );
    if (raw === null) {
      throw scopedContainerFault(
        `${label} pi agent auth.json is missing from its slot`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw scopedContainerFault(
        `${label} pi agent auth.json is not valid JSON`,
      );
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw scopedContainerFault(
        `${label} pi agent auth.json is not a flat provider-keyed record`,
      );
    }
    const keys = Object.keys(parsed).sort();
    if (
      keys.length !== 1 ||
      keys[0] !== oauth.provider ||
      !Object.hasOwn(parsed, oauth.provider)
    ) {
      throw scopedContainerFault(
        `${label} pi agent auth.json must carry exactly the canonical provider '${oauth.provider}' entry`,
      );
    }
  }
}

/**
 * Whether two credential scopes assert the SAME delivery contract, compared
 * through one canonical payload so key order cannot make identical contracts
 * look different. Used both to bind staged material to the corpus-rederived
 * scope and, in preflight, to require a persisted scope to still be the one
 * its selection resolves to.
 */
export function credentialScopesEqual(
  a: CredentialScope,
  b: CredentialScope,
): boolean {
  return (
    JSON.stringify(scopeSignaturePayload(a)) ===
    JSON.stringify(scopeSignaturePayload(b))
  );
}

function scopeSignaturePayload(scope: CredentialScope): unknown {
  if (scope.kind === 'empty') {
    return { kind: 'empty' };
  }
  if (scope.kind === 'grading') {
    return {
      schemaVersion: scope.schemaVersion,
      kind: scope.kind,
      agent: null,
      oauth: null,
      checks: scope.checks.map((check) => ({
        check_id: check.check_id,
        credential: check.credential,
        api_key_env: check.api_key_env,
        api: check.api,
        model: check.model,
        endpoint: check.endpoint,
      })),
    };
  }
  const oauth =
    scope.oauth === null
      ? null
      : scope.oauth.kind === 'pi'
        ? {
            kind: scope.oauth.kind,
            mountName: scope.oauth.mountName,
            provider: scope.oauth.provider,
          }
        : { kind: scope.oauth.kind, mountName: scope.oauth.mountName };
  return {
    schemaVersion: scope.schemaVersion,
    kind: scope.kind,
    agent: scope.agent,
    runtimeFamily: scope.runtimeFamily,
    credential: scope.credential,
    agentEnv: scope.agentEnv.map((projection) => ({
      destination: projection.destinationName,
      sources: [...projection.sourceNames],
    })),
    geminiAuthType: scope.geminiAuthType,
    oauth,
  };
}

// The one consistency rule for both staged and active material: the scope's
// complete shape, the material discriminant matching the scope's, empty
// material carrying no supervisor file or mounts, live material carrying its
// supervisor file, every projected path being EXACTLY its fixed slot path
// (never a descendant), the auth mounts corresponding exactly to the scope's
// own oauth projection, and the projected auth tree binding to that
// projection's file set.
function requireScopedMaterialShape(
  loaded: LoadedApplianceConfig,
  label: string,
  material: {
    readonly kind: 'empty' | 'live';
    readonly credentialScope: CredentialScope;
    readonly agentEnvFile: string;
    readonly supervisorExecEnvFile: string | null;
    readonly authMounts: readonly ProjectedAuthMount[];
  },
  rootDir: string,
): void {
  const root = resolve(rootDir);
  const scope = material.credentialScope;
  requireScopeShape(`${label} credential scope`, scope);
  if (material.kind !== scope.kind) {
    throw scopedContainerFault(
      `${label} pairs ${material.kind} material with a ${scope.kind} credential scope; the material discriminant is the sole scope authority`,
    );
  }
  if (resolve(material.agentEnvFile) !== join(root, SCOPED_AGENT_ENV_FILE)) {
    throw scopedContainerFault(
      `${label} agent env file is not the fixed slot path: ${material.agentEnvFile}`,
    );
  }
  if (scope.kind === 'empty') {
    if (material.supervisorExecEnvFile !== null) {
      throw scopedContainerFault(
        `empty ${label} cannot carry a supervisor exec env file`,
      );
    }
    if (material.authMounts.length !== 0) {
      throw scopedContainerFault(`empty ${label} cannot carry auth mounts`);
    }
  } else {
    if (
      typeof material.supervisorExecEnvFile !== 'string' ||
      material.supervisorExecEnvFile === ''
    ) {
      throw scopedContainerFault(
        `live ${label} must carry its supervisor exec env file`,
      );
    }
    if (
      resolve(material.supervisorExecEnvFile) !==
      join(root, SCOPED_SUPERVISOR_ENV_FILE)
    ) {
      throw scopedContainerFault(
        `${label} supervisor exec env file is not the fixed slot path: ${material.supervisorExecEnvFile}`,
      );
    }
    const expected = scope.oauth === null ? [] : [scope.oauth.mountName];
    const actual = material.authMounts.map((mount) => mount.name);
    if (
      actual.length !== expected.length ||
      expected.some((name, index) => actual[index] !== name)
    ) {
      throw scopedContainerFault(
        `${label} auth mounts [${actual.join(', ')}] do not correspond exactly to the scope's oauth projection [${expected.join(', ')}]`,
      );
    }
  }
  for (const mount of material.authMounts) {
    if (
      resolve(mount.path) !== resolve(join(root, SCOPED_AUTH_DIR, mount.name))
    ) {
      throw scopedContainerFault(
        `${label} auth mount '${mount.name}' is not the fixed slot path: ${mount.path}`,
      );
    }
  }
  requireProjectedAuthTree(label, root, scope);
  requireScopeToPayloadBinding(loaded, label, material, rootDir);
}

/**
 * Scoped wrapper `up` argv: the active agent env file, --no-default-auth
 * (which also disables every wrapper host-home fallback), and only the exact
 * projected auth directories. The supervisor exec env file never appears
 * here — it crosses only at exec time.
 */
export function scopedUpContainerArgs(
  loaded: LoadedApplianceConfig,
  active: ActiveCredentialMaterial,
): string[] {
  if (resolve(active.root) !== fixedScopedSlot(loaded, 'active')) {
    throw scopedContainerFault(
      `active material does not point at the fixed active slot: ${active.root}`,
    );
  }
  requireScopedMaterialShape(loaded, 'active material', active, active.root);
  const args = [
    '--name',
    loaded.config.container.name,
    '--superpowers-root',
    loaded.config.superpowers.path,
    '--env-file',
    active.agentEnvFile,
    '--no-default-auth',
  ];
  for (const mount of active.authMounts) {
    args.push('--auth', `${mount.name}=${mount.path}`);
  }
  args.push('up');
  return args;
}

/**
 * Scoped wrapper `exec` argv: only the configured name, the expected
 * immutable container ID, the optional exec env file, `exec`, and the
 * command. It carries no bundle env-file or auth mounts and rediscovers no
 * paths.
 */
export function scopedExecContainerArgs(
  loaded: LoadedApplianceStateConfig,
  lease: ContainerLease,
  command: readonly string[],
  options: { readonly execEnvFile?: string } = {},
): string[] {
  if (lease.name !== loaded.config.container.name) {
    throw scopedContainerFault(
      `lease container name '${lease.name}' does not match configured '${loaded.config.container.name}'`,
    );
  }
  if (lease.id.trim() === '' || /\s/.test(lease.id)) {
    throw scopedContainerFault(
      'lease container id must be a single non-blank token',
    );
  }
  if (command.length === 0) {
    throw scopedContainerFault('scoped exec requires a command');
  }
  const args = [
    '--name',
    loaded.config.container.name,
    '--expected-container-id',
    lease.id,
  ];
  if (options.execEnvFile !== undefined) {
    if (!isAbsolute(options.execEnvFile)) {
      throw scopedContainerFault(
        `exec env file must be an absolute path: ${options.execEnvFile}`,
      );
    }
    args.push('--exec-env-file', options.execEnvFile);
  }
  args.push('exec', ...command);
  return args;
}

const GRADING_INPUT_DESTINATION = '/run/quorum/grading-input';
const GRADING_OUTPUT_DESTINATION = '/run/quorum/grading-output';
const GRADING_CREDENTIALS_DESTINATION = '/run/quorum/grading-credentials';
const GRADING_EVIDENCE_DESTINATION = '/run/quorum/grading-evidence';
const GRADING_CODE_DESTINATION = '/workspace/evals';
const GRADING_SUPERPOWERS_DESTINATION = '/workspace/superpowers';
const GRADING_RESULTS_DESTINATION = '/workspace/evals/results';
const GRADING_PASSWD_DESTINATION = '/etc/passwd';
const GRADING_GROUP_DESTINATION = '/etc/group';

function gradingScopeShape(
  scope: GradingCredentialScope,
): GradingCredentialScope {
  const parsed = CredentialScopeSchema.parse(scope);
  if (parsed.kind !== 'grading') {
    throw scopedContainerFault(
      `grading container requires a grading credential scope, got ${parsed.kind}`,
    );
  }
  return GradingCredentialScopeSchema.parse(parsed);
}

function gradingMountFault(message: string): ApplianceError {
  return new ApplianceError('config_invalid', 'container', message);
}

function assertGradingMountRoots(
  loaded: LoadedApplianceStateConfig,
  mounts: GradingMounts,
  credentialRoot: string | null,
): GradingMounts {
  const checked = GradingMountsSchema.safeParse(mounts);
  if (!checked.success) {
    throw gradingMountFault(
      `invalid grading mount roots: ${checked.error.message}`,
    );
  }
  const value = checked.data;
  if (value.inputContainerRoot !== GRADING_INPUT_DESTINATION) {
    throw gradingMountFault(
      `grading input must use ${GRADING_INPUT_DESTINATION}, got ${value.inputContainerRoot}`,
    );
  }
  if (value.gradesContainerRoot !== GRADING_OUTPUT_DESTINATION) {
    throw gradingMountFault(
      `grading output must use ${GRADING_OUTPUT_DESTINATION}, got ${value.gradesContainerRoot}`,
    );
  }
  const input = canonicalGradingHostDir(
    value.inputHostRoot,
    'grading input root',
  );
  const output = canonicalGradingHostDir(
    value.gradesHostRoot,
    'grading output root',
  );
  const results = canonicalGradingHostDir(
    loaded.config.container.results_root,
    'results root',
  );
  const evals = canonicalGradingHostDir(loaded.config.evals.path, 'evals repo');
  const superpowers = canonicalGradingHostDir(
    loaded.config.superpowers.path,
    'superpowers repo',
  );
  // Input and output are separate host roots. They are sibling container
  // destinations, so allowing either host root to contain the other would
  // leave a writable output alias for checker-visible evidence.
  if (pathsOverlap(input, output)) {
    throw gradingMountFault('grading output overlaps retained grading input');
  }
  if (pathsOverlap(output, evals) || pathsOverlap(output, results)) {
    throw gradingMountFault(
      'grading output overlaps a retained source or results root',
    );
  }
  if (pathsOverlap(output, superpowers)) {
    throw gradingMountFault('grading output overlaps the superpowers repo');
  }
  if (credentialRoot !== null) {
    if (!isAbsolute(credentialRoot) || credentialRoot.includes('\0')) {
      throw gradingMountFault(
        `grading credential root must be an absolute path: ${credentialRoot}`,
      );
    }
    const credentials = canonicalGradingHostDir(
      credentialRoot,
      'grading credential root',
    );
    if (pathsOverlap(credentials, input)) {
      throw gradingMountFault(
        'grading credential root overlaps retained grading input',
      );
    }
    if (
      pathsOverlap(credentials, evals) ||
      pathsOverlap(credentials, results) ||
      pathsOverlap(credentials, superpowers)
    ) {
      throw gradingMountFault(
        'grading credential root overlaps a retained source or results root',
      );
    }
    if (pathsOverlap(credentials, output)) {
      throw gradingMountFault(
        'grading credential root overlaps grading output',
      );
    }
  }
  // The wrapper rejects `.`/`..` components and resolves bind sources before
  // Docker sees them. Return the same canonical no-follow identities used by
  // topology validation so command construction, signatures, and inspection
  // all bind to one spelling of each host root.
  return {
    ...value,
    inputHostRoot: input,
    gradesHostRoot: output,
  };
}

function assertGradingEvidenceMount(
  loaded: LoadedApplianceStateConfig,
  mounts: GradingMounts,
  evidenceMount: GradingEvidenceMount,
  gradingCredentialRoot: string | null,
): GradingEvidenceMount {
  const checked = GradingEvidenceMountSchema.safeParse(evidenceMount);
  if (!checked.success) {
    throw gradingMountFault(
      `invalid grading evidence mount: ${checked.error.message}`,
    );
  }
  if (checked.data.evidenceContainerRoot !== GRADING_EVIDENCE_DESTINATION) {
    throw gradingMountFault(
      `grading evidence must use ${GRADING_EVIDENCE_DESTINATION}, got ${checked.data.evidenceContainerRoot}`,
    );
  }
  const evidence = canonicalGradingHostDir(
    checked.data.evidenceHostRoot,
    'grading evidence root',
  );
  const input = canonicalGradingHostDir(
    mounts.inputHostRoot,
    'grading input root',
  );
  const output = canonicalGradingHostDir(
    mounts.gradesHostRoot,
    'grading output root',
  );
  const evals = canonicalGradingHostDir(loaded.config.evals.path, 'evals repo');
  const superpowers = canonicalGradingHostDir(
    loaded.config.superpowers.path,
    'superpowers repo',
  );
  const results = canonicalGradingHostDir(
    loaded.config.container.results_root,
    'results root',
  );
  if (
    pathsOverlap(evidence, input) ||
    pathsOverlap(evidence, output) ||
    pathsOverlap(evidence, evals) ||
    pathsOverlap(evidence, superpowers) ||
    pathsOverlap(evidence, results)
  ) {
    throw gradingMountFault(
      'grading evidence root must be separate from retained, writable, and code roots',
    );
  }
  if (gradingCredentialRoot !== null) {
    const credentials = canonicalGradingHostDir(
      gradingCredentialRoot,
      'grading credential root',
    );
    if (pathsOverlap(evidence, credentials)) {
      throw gradingMountFault(
        'grading evidence root overlaps grading credential root',
      );
    }
  }
  return {
    ...checked.data,
    evidenceHostRoot: evidence,
  };
}

function canonicalGradingCredentialRoot(root: string | null): string | null {
  return root === null
    ? null
    : canonicalGradingHostDir(root, 'grading credential root');
}

/** Build the explicit zero-subject-auth wrapper invocation for grading. */
export function gradingUpContainerArgs(
  loaded: LoadedApplianceStateConfig,
  mounts: GradingMounts,
  gradingCredentialRoot: string | null = null,
  evidenceMount: GradingEvidenceMount | null = null,
): string[] {
  const checkedCredentialRoot = canonicalGradingCredentialRoot(
    gradingCredentialRoot,
  );
  const checked = assertGradingMountRoots(
    loaded,
    mounts,
    checkedCredentialRoot,
  );
  const args = [
    '--name',
    loaded.config.container.name,
    '--superpowers-root',
    loaded.config.superpowers.path,
    '--grading-input',
    checked.inputHostRoot,
    '--grading-output',
    checked.gradesHostRoot,
  ];
  if (evidenceMount !== null) {
    const checkedEvidence = assertGradingEvidenceMount(
      loaded,
      checked,
      evidenceMount,
      checkedCredentialRoot,
    );
    args.push('--grading-evidence', checkedEvidence.evidenceHostRoot);
  }
  if (checkedCredentialRoot !== null) {
    args.push('--grading-credentials', checkedCredentialRoot);
  }
  args.push('up');
  return args;
}

function gradingMountSignature(
  loaded: LoadedApplianceStateConfig,
  scope: GradingCredentialScope,
  mounts: GradingMounts,
  gradingCredentialRoot: string | null,
  evidenceMount: GradingEvidenceMount | null,
): string {
  const payload = {
    evals: loaded.config.evals.path,
    superpowers: loaded.config.superpowers.path,
    results_root: loaded.config.container.results_root,
    mounts: {
      input_host_root: mounts.inputHostRoot,
      input_container_root: mounts.inputContainerRoot,
      input_read_only: true,
      grades_host_root: mounts.gradesHostRoot,
      grades_container_root: mounts.gradesContainerRoot,
      grades_read_only: false,
      code_read_only: true,
      superpowers_read_only: true,
      results_read_only: true,
      // The private source path is intentionally inside the opaque signature
      // only. Public job/provenance records carry the fixed destination and
      // read-only fact, while exact-ID recovery still binds this lease to the
      // same private transport generation.
      credentials_host_root: gradingCredentialRoot,
      credentials_container_root:
        gradingCredentialRoot === null ? null : GRADING_CREDENTIALS_DESTINATION,
      credentials_read_only: gradingCredentialRoot !== null,
      evidence_host_root: evidenceMount?.evidenceHostRoot ?? null,
      evidence_container_root: evidenceMount?.evidenceContainerRoot ?? null,
      evidence_read_only: evidenceMount !== null,
    },
    scope: {
      schema_version: scope.schemaVersion,
      kind: scope.kind,
      agent: null,
      oauth: null,
      checks: scope.checks.map((check) => ({
        check_id: check.check_id,
        credential: check.credential,
        api_key_env: check.api_key_env,
        api: check.api,
        model: check.model,
        endpoint: check.endpoint,
      })),
    },
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface GradingContainerLease extends ContainerLease {
  readonly credentialScope: GradingCredentialScope;
  readonly gradingMounts: GradingMounts;
  readonly gradingEvidenceMount: GradingEvidenceMount | null;
  /** Runtime-only host path; omitted from public provenance and job output. */
  readonly gradingCredentialRoot: string | null;
}

function gradingCapturedMount(
  capturedId: string,
  mounts: readonly CapturedMount[],
  destination: string,
  source: string,
  writable: boolean,
): void {
  const matches = mounts.filter((mount) => mount.Destination === destination);
  if (matches.length !== 1) {
    throw capturedFault(
      capturedId,
      `must expose exactly one ${destination} mount, found ${matches.length}`,
    );
  }
  const mount = matches[0];
  if (mount === undefined || mount.Type !== 'bind') {
    throw capturedFault(capturedId, `${destination} mount is not a bind mount`);
  }
  if (mount.RW !== writable) {
    throw capturedFault(
      capturedId,
      `${destination} mount must be ${writable ? 'writable' : 'read-only'}`,
    );
  }
  if (capturedMountSource(mount.Source) !== source) {
    throw capturedFault(
      capturedId,
      `${destination} mount source does not match the asserted grading root`,
    );
  }
}

function requireCapturedGradingMountTopology(
  loaded: LoadedApplianceStateConfig,
  capturedId: string,
  record: unknown,
  mounts: GradingMounts,
  gradingCredentialRoot: string | null,
  evidenceMount: GradingEvidenceMount | null,
): void {
  const captured = parseCapturedMounts(capturedId, record);
  const checked = assertGradingMountRoots(
    loaded,
    mounts,
    gradingCredentialRoot,
  );
  const expected: Record<string, string> = {
    [GRADING_INPUT_DESTINATION]: canonicalGradingHostDir(
      checked.inputHostRoot,
      'grading input root',
    ),
    [GRADING_OUTPUT_DESTINATION]: canonicalGradingHostDir(
      checked.gradesHostRoot,
      'grading output root',
    ),
    [GRADING_CODE_DESTINATION]: canonicalGradingHostDir(
      loaded.config.evals.path,
      'evals repo',
    ),
    [GRADING_SUPERPOWERS_DESTINATION]: canonicalGradingHostDir(
      loaded.config.superpowers.path,
      'superpowers repo',
    ),
    [GRADING_RESULTS_DESTINATION]: canonicalGradingHostDir(
      loaded.config.container.results_root,
      'results root',
    ),
  };
  // The wrapper creates these two host-generated identity files beside its
  // private grading runtime state. They are ordinary read-only bind mounts,
  // not credential authority, but actual Docker inspection includes them in
  // Mounts and the topology check must account for their exact sources too.
  const gradingRuntimeRoot = join(
    loaded.config.container.results_root,
    `.container-runtime-grading-${loaded.config.container.name}`,
  );
  for (const [destination, file] of [
    [GRADING_PASSWD_DESTINATION, 'passwd'],
    [GRADING_GROUP_DESTINATION, 'group'],
  ] as const) {
    const source = join(gradingRuntimeRoot, file);
    try {
      expected[destination] = canonicalHostPath(
        source,
        `grading runtime ${file}`,
      );
    } catch {
      // A unit-level runner may omit Docker's generated identity mounts. If
      // the source is present, however, it must be asserted exactly rather
      // than silently accepting a replacement source.
    }
  }
  const checkedEvidence =
    evidenceMount === null
      ? null
      : assertGradingEvidenceMount(
          loaded,
          checked,
          evidenceMount,
          gradingCredentialRoot,
        );
  if (checkedEvidence !== null) {
    expected[GRADING_EVIDENCE_DESTINATION] = canonicalGradingHostDir(
      checkedEvidence.evidenceHostRoot,
      'grading evidence root',
    );
  }
  const writable: ReadonlySet<string> = new Set([GRADING_OUTPUT_DESTINATION]);
  for (const [destination, source] of Object.entries(expected)) {
    gradingCapturedMount(
      capturedId,
      captured,
      destination,
      source,
      writable.has(destination),
    );
  }
  if (gradingCredentialRoot !== null) {
    gradingCapturedMount(
      capturedId,
      captured,
      GRADING_CREDENTIALS_DESTINATION,
      canonicalGradingHostDir(gradingCredentialRoot, 'grading credential root'),
      false,
    );
  } else if (
    captured.some(
      (mount) => mount.Destination === GRADING_CREDENTIALS_DESTINATION,
    )
  ) {
    throw capturedFault(
      capturedId,
      `has a grading credential mount despite zero-material scope`,
    );
  }

  const asserted = new Map<string, string>(
    Object.entries(expected).map(([destination, source]) => [
      destination,
      source,
    ]),
  );
  if (gradingCredentialRoot !== null) {
    asserted.set(
      GRADING_CREDENTIALS_DESTINATION,
      canonicalGradingHostDir(gradingCredentialRoot, 'grading credential root'),
    );
  }
  const input = asserted.get(GRADING_INPUT_DESTINATION);
  const evidence = asserted.get(GRADING_EVIDENCE_DESTINATION);
  for (const mount of captured) {
    const source = capturedMountSource(mount.Source);
    const isAsserted = asserted.get(mount.Destination) === source;
    if (mount.RW && input !== undefined && pathsOverlap(source, input)) {
      throw capturedFault(
        capturedId,
        `has a writable mount overlapping retained grading input at ${mount.Destination}`,
      );
    }
    if (mount.RW && evidence !== undefined && pathsOverlap(source, evidence)) {
      throw capturedFault(
        capturedId,
        `has a writable mount overlapping normalized grading evidence at ${mount.Destination}`,
      );
    }
    if (inAuthNamespace(mount.Destination)) {
      throw capturedFault(
        capturedId,
        `exposes subject OAuth material at ${mount.Destination}`,
      );
    }
    if (
      mount.Destination === CREDENTIAL_ENV_DESTINATION ||
      mount.Destination.startsWith('/run/evals/')
    ) {
      throw capturedFault(
        capturedId,
        `exposes subject credential material at ${mount.Destination}`,
      );
    }
    if (!isAsserted) {
      throw capturedFault(
        capturedId,
        `has an unasserted grading mount at ${mount.Destination}`,
      );
    }
  }
}

function inspectCapturedGradingContainer(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
  capturedId: string,
  mounts: GradingMounts,
  gradingCredentialRoot: string | null,
  evidenceMount: GradingEvidenceMount | null,
): string | null {
  const result = runner.run('docker', ['container', 'inspect', capturedId]);
  if (result.status !== 0) {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `captured grading container ${capturedId} is not inspectable: ${commandSummary(result)}`,
    );
  }
  let record: unknown;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    record = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `captured grading container ${capturedId} inspection returned malformed JSON`,
    );
  }
  const id = stringField(record, 'Id');
  if (id !== capturedId) {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `inspection of captured grading container ${capturedId} identified a different container; refusing to bless it`,
    );
  }
  requireCapturedGradingMountTopology(
    loaded,
    capturedId,
    record,
    mounts,
    gradingCredentialRoot,
    evidenceMount,
  );
  return stringField(record, 'Image') ?? stringField(record, 'ImageID');
}

function gradingReconcileFault(error: unknown): ApplianceError {
  if (error instanceof ApplianceError) return error;
  return new ApplianceError(
    'container_unhealthy',
    'container',
    `grading container reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

export interface CapturedGradingContainerIdentity {
  readonly name: string;
  readonly id: string;
}

/** Reconciliation captured an immutable grading-container identity, but its
 * rollback could not confirm termination. This is deliberately not a lease:
 * inspection did not verify the image or mount topology. */
export class GradingContainerReconciliationError extends ApplianceError {
  readonly capturedIdentity: CapturedGradingContainerIdentity;
  readonly rollbackError: string;

  constructor(
    original: ApplianceError,
    capturedIdentity: CapturedGradingContainerIdentity,
    rollbackError: string,
  ) {
    super(
      original.code,
      original.step,
      `${original.message}; rollback of captured grading container ${capturedIdentity.id} also failed: ${rollbackError}`,
    );
    this.name = 'GradingContainerReconciliationError';
    this.capturedIdentity = capturedIdentity;
    this.rollbackError = rollbackError;
  }
}

/**
 * Bring up a grading-only container and bind its lease to the immutable ID
 * returned by the wrapper.  The caller supplies the frozen scope and the
 * private transport root; neither is rediscovered from ambient credentials.
 */
export function reconcileGradingContainer(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
  scope: GradingCredentialScope,
  mounts: GradingMounts,
  gradingCredentialRoot: string | null = null,
  evidenceMount: GradingEvidenceMount | null = null,
): GradingContainerLease {
  const checkedScope = gradingScopeShape(scope);
  const needsCredentialTransport = checkedScope.checks.some(
    (check) => check.credential !== null,
  );
  if (needsCredentialTransport && gradingCredentialRoot === null) {
    throw scopedContainerFault(
      'credentialed grading scope requires a private credential transport root',
    );
  }
  if (!needsCredentialTransport && gradingCredentialRoot !== null) {
    throw scopedContainerFault(
      'credential-free grading scope must omit the private credential transport root',
    );
  }
  const checkedCredentialRoot = canonicalGradingCredentialRoot(
    gradingCredentialRoot,
  );
  const checkedMounts = assertGradingMountRoots(
    loaded,
    mounts,
    checkedCredentialRoot,
  );
  const checkedEvidence =
    evidenceMount === null
      ? null
      : assertGradingEvidenceMount(
          loaded,
          checkedMounts,
          evidenceMount,
          checkedCredentialRoot,
        );
  if (checkedEvidence === null) {
    throw scopedContainerFault(
      'grading container requires a separate read-only normalized evidence mount',
    );
  }
  let capturedId: string | null = null;
  let capturedIdentity: CapturedGradingContainerIdentity | null = null;
  try {
    if (inspectContainerState(loaded, runner) !== 'missing') {
      downContainer(loaded, runner);
    }
    const up = runner.run(
      evalsContainerPath(loaded),
      gradingUpContainerArgs(
        loaded,
        checkedMounts,
        checkedCredentialRoot,
        checkedEvidence,
      ),
    );
    requireContainerCommand(
      up,
      'container_unhealthy',
      'grading container up failed',
    );
    const stdoutId = up.stdout.trim();
    if (!/^[0-9a-f]{64}$/.test(stdoutId) || /\s/.test(stdoutId)) {
      throw new ApplianceError(
        'container_unhealthy',
        'container',
        'grading up did not return a full 64-hex docker container id on stdout',
      );
    }
    capturedId = stdoutId;
    capturedIdentity = {
      name: loaded.config.container.name,
      id: capturedId,
    };
    const imageId = inspectCapturedGradingContainer(
      loaded,
      runner,
      capturedId,
      checkedMounts,
      checkedCredentialRoot,
      checkedEvidence,
    );
    return {
      name: capturedIdentity.name,
      id: capturedIdentity.id,
      imageId,
      mountSignature: gradingMountSignature(
        loaded,
        checkedScope,
        checkedMounts,
        checkedCredentialRoot,
        checkedEvidence,
      ),
      credentialScope: checkedScope,
      gradingMounts: checkedMounts,
      gradingEvidenceMount: checkedEvidence,
      gradingCredentialRoot: checkedCredentialRoot,
    };
  } catch (error) {
    const original = gradingReconcileFault(error);
    if (capturedIdentity !== null) {
      try {
        const cleanup = runner.run('docker', ['rm', '-f', capturedIdentity.id]);
        if (cleanup.status !== 0) {
          throw new GradingContainerReconciliationError(
            original,
            capturedIdentity,
            commandSummary(cleanup),
          );
        }
      } catch (cleanupError) {
        if (cleanupError instanceof GradingContainerReconciliationError) {
          throw cleanupError;
        }
        throw new GradingContainerReconciliationError(
          original,
          capturedIdentity,
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
        );
      }
    }
    throw original;
  }
}

// The scoped mount signature describes the COMPLETE asserted non-secret
// scope — schema version, identity, agent env projections, gemini mode, and
// the oauth projector's kind/mount/provider — plus the fixed active
// destinations. Never secret values, so a secret rotation does not change
// it while any change to the asserted delivery contract does.
function scopedMountSignature(
  loaded: LoadedApplianceConfig,
  active: ActiveCredentialMaterial,
): string {
  const scope = active.credentialScope;
  const oauth =
    scope.kind === 'live' && scope.oauth !== null
      ? scope.oauth.kind === 'pi'
        ? {
            kind: scope.oauth.kind,
            mountName: scope.oauth.mountName,
            provider: scope.oauth.provider,
          }
        : { kind: scope.oauth.kind, mountName: scope.oauth.mountName }
      : null;
  const payload = {
    evals: loaded.config.evals.path,
    superpowers: loaded.config.superpowers.path,
    results_root: loaded.config.container.results_root,
    scope: {
      schema_version: scope.schemaVersion,
      kind: scope.kind,
      agent: scope.agent,
      runtime_family: scope.runtimeFamily,
      credential: scope.credential,
      agent_env:
        scope.kind === 'live'
          ? scope.agentEnv.map((projection) => ({
              destination: projection.destinationName,
              sources: [...projection.sourceNames],
            }))
          : [],
      gemini_auth_type: scope.geminiAuthType,
      oauth,
    },
    agent_env_file: active.agentEnvFile,
    supervisor_exec_env_file: active.supervisorExecEnvFile,
    auth_mounts: active.authMounts.map((mount) => ({
      name: mount.name,
      path: mount.path,
    })),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function canonicalHostPath(path: string, what: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `the asserted ${what} could not be canonicalized for mount validation: ${path}`,
    );
  }
}

function canonicalGradingHostDir(path: string, what: string): string {
  try {
    assertRealDirNoFollow(path, what);
    return realpathSync(path);
  } catch (error: unknown) {
    if (error instanceof ApplianceError) {
      throw error;
    }
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `the asserted ${what} could not be canonicalized for grading mount validation: ${path}`,
    );
  }
}

// The best-effort host identity of a CAPTURED mount source. Unlike the
// asserted paths, this string comes from the container runtime and may name
// something unresolvable (a volume the current user cannot traverse, a path
// removed since creation), so it must never abort validation: an
// unresolvable source is compared in its normalized form, which is enough
// because a source that actually delivers protected material resolves.
function capturedMountSource(raw: string): string {
  const normalized = resolve(raw);
  try {
    return realpathSync(normalized);
  } catch {
    return normalized;
  }
}

// Whether `ancestor` is `path` or a directory containing it.
function pathContains(ancestor: string, path: string): boolean {
  return path === ancestor || path.startsWith(ancestor + sep);
}

function pathsOverlap(a: string, b: string): boolean {
  return pathContains(a, b) || pathContains(b, a);
}

const AUTH_ROOT_DESTINATION = '/auth';

// Whether a container-side destination lands inside the fixed auth namespace,
// compared COMPONENT-WISE so /auth itself is inside it and /authority is not.
function inAuthNamespace(destination: string): boolean {
  return pathContains(AUTH_ROOT_DESTINATION, resolve('/', destination));
}

interface CapturedMount {
  readonly Type: string;
  readonly Source: string;
  readonly Destination: string;
  readonly RW: boolean;
}

function capturedFault(capturedId: string, message: string): ApplianceError {
  return new ApplianceError(
    'container_unhealthy',
    'container',
    `captured container ${capturedId} ${message}`,
  );
}

function parseCapturedMounts(
  capturedId: string,
  record: unknown,
): CapturedMount[] {
  if (typeof record !== 'object' || record === null) {
    throw capturedFault(capturedId, 'inspection returned no mount array');
  }
  const raw = (record as Record<string, unknown>)['Mounts'];
  if (!Array.isArray(raw)) {
    throw capturedFault(capturedId, 'inspection returned no mount array');
  }
  return raw.map((entry): CapturedMount => {
    if (typeof entry !== 'object' || entry === null) {
      throw capturedFault(capturedId, 'has a malformed mount entry');
    }
    const mount = entry as Record<string, unknown>;
    if (
      typeof mount['Type'] !== 'string' ||
      typeof mount['Source'] !== 'string' ||
      typeof mount['Destination'] !== 'string' ||
      typeof mount['RW'] !== 'boolean'
    ) {
      throw capturedFault(capturedId, 'has a malformed mount entry');
    }
    return {
      Type: mount['Type'],
      Source: mount['Source'],
      Destination: mount['Destination'],
      RW: mount['RW'],
    };
  });
}

/**
 * Validate the captured container's ACTUAL mount topology against both the
 * asserted active material and the loaded appliance boundaries.
 *
 * Two halves, and both are load-bearing. The asserted half requires exactly
 * one read-only bind of the active agent env file at
 * /run/evals/credentials.env and exactly one read-only bind of each asserted
 * projected auth directory at its fixed destination. The boundary half then
 * sweeps EVERY captured mount, whatever it is called and wherever it hangs:
 * no source may touch the blessed credential bundle, none may be or contain
 * the worker-only supervisor exec env file, nothing in the fixed auth
 * namespace (including /auth itself) may be other than an exact asserted
 * projection, and no other part of the scoped credential state may cross into
 * the container at all. Any drift is a typed refusal; the caller rolls back
 * exactly the captured id.
 */
function requireCapturedMountTopology(
  loaded: LoadedApplianceConfig,
  capturedId: string,
  record: unknown,
  active: ActiveCredentialMaterial,
): void {
  const mounts = parseCapturedMounts(capturedId, record);
  const envMounts = mounts.filter(
    (mount) => mount.Destination === CREDENTIAL_ENV_DESTINATION,
  );
  if (envMounts.length !== 1) {
    throw capturedFault(
      capturedId,
      `must expose exactly one ${CREDENTIAL_ENV_DESTINATION} mount, found ${envMounts.length}`,
    );
  }
  const envMount = envMounts[0];
  if (envMount === undefined) {
    throw capturedFault(
      capturedId,
      `must expose exactly one ${CREDENTIAL_ENV_DESTINATION} mount`,
    );
  }
  if (envMount.Type !== 'bind') {
    throw capturedFault(
      capturedId,
      `${CREDENTIAL_ENV_DESTINATION} mount is not a bind mount`,
    );
  }
  if (envMount.RW) {
    throw capturedFault(
      capturedId,
      `${CREDENTIAL_ENV_DESTINATION} mount must be read-only`,
    );
  }
  if (
    envMount.Source !== canonicalHostPath(active.agentEnvFile, 'agent env file')
  ) {
    throw capturedFault(
      capturedId,
      `${CREDENTIAL_ENV_DESTINATION} mount source does not match the asserted agent env file`,
    );
  }

  // Destination -> the one canonical host source the asserted material
  // authorizes there. The boundary sweep below blesses a mount only when it
  // matches such a pair exactly, so neither a second copy of an asserted
  // source at another destination nor a differently-spelled destination can
  // pass as asserted.
  const asserted = new Map<string, string>([
    [CREDENTIAL_ENV_DESTINATION, capturedMountSource(envMount.Source)],
  ]);
  for (const mount of active.authMounts) {
    const destination = Object.hasOwn(AUTH_MOUNT_DESTINATION, mount.name)
      ? AUTH_MOUNT_DESTINATION[mount.name]
      : undefined;
    if (destination === undefined) {
      throw capturedFault(
        capturedId,
        `has an unknown projected auth mount name '${String(mount.name)}'`,
      );
    }
    const matches = mounts.filter((entry) => entry.Destination === destination);
    if (matches.length !== 1) {
      throw capturedFault(
        capturedId,
        `must expose exactly one ${destination} mount, found ${matches.length}`,
      );
    }
    const match = matches[0];
    if (match === undefined) {
      throw capturedFault(
        capturedId,
        `must expose exactly one ${destination} mount`,
      );
    }
    if (match.Type !== 'bind') {
      throw capturedFault(
        capturedId,
        `${destination} mount is not a bind mount`,
      );
    }
    if (match.RW) {
      throw capturedFault(capturedId, `${destination} mount must be read-only`);
    }
    if (
      match.Source !==
      canonicalHostPath(mount.path, `projected auth directory ${mount.name}`)
    ) {
      throw capturedFault(
        capturedId,
        `${destination} mount source does not match the asserted projected auth directory`,
      );
    }
    asserted.set(destination, capturedMountSource(match.Source));
  }

  const bundleRoot = canonicalHostPath(
    loaded.config.credential_bundle.path,
    'credential bundle',
  );
  const scopedStateRoot = canonicalHostPath(
    fixedScopedRoot(loaded),
    'scoped credential state root',
  );
  const supervisorSource =
    active.supervisorExecEnvFile === null
      ? null
      : canonicalHostPath(
          active.supervisorExecEnvFile,
          'supervisor exec env file',
        );

  for (const mount of mounts) {
    const source = capturedMountSource(mount.Source);
    const isAsserted = asserted.get(mount.Destination) === source;

    if (pathsOverlap(source, bundleRoot)) {
      throw capturedFault(
        capturedId,
        `mounts the blessed credential bundle at ${mount.Destination}, which must never enter the container`,
      );
    }
    if (supervisorSource !== null && pathContains(source, supervisorSource)) {
      throw capturedFault(
        capturedId,
        `mounts the supervisor exec env file at ${mount.Destination}, which must never enter the container`,
      );
    }
    if (inAuthNamespace(mount.Destination) && !isAsserted) {
      throw capturedFault(
        capturedId,
        `exposes an unasserted auth mount at ${mount.Destination}`,
      );
    }
    if (pathsOverlap(source, scopedStateRoot) && !isAsserted) {
      throw capturedFault(
        capturedId,
        `mounts unasserted scoped credential state at ${mount.Destination}`,
      );
    }
  }
}

// Inspect the captured container BY ID and require the record to identify
// exactly that ID (a name lookup is never blessed as the lease identity)
// and to expose exactly the asserted credential mount topology. Returns the
// image id for the lease.
function inspectCapturedContainer(
  loaded: LoadedApplianceConfig,
  runner: CommandRunner,
  capturedId: string,
  active: ActiveCredentialMaterial,
): string | null {
  const result = runner.run('docker', ['container', 'inspect', capturedId]);
  if (result.status !== 0) {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `captured container ${capturedId} is not inspectable: ${commandSummary(result)}`,
    );
  }
  let record: unknown;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    record = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `captured container ${capturedId} inspection returned malformed JSON`,
    );
  }
  const id = stringField(record, 'Id');
  if (id === null) {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `captured container ${capturedId} inspection returned no id`,
    );
  }
  if (id !== capturedId) {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      `inspection of captured container ${capturedId} identified a different container; refusing to bless it`,
    );
  }
  requireCapturedMountTopology(loaded, capturedId, record, active);
  return stringField(record, 'Image') ?? stringField(record, 'ImageID');
}

function stableReconcileError(error: unknown): ApplianceError {
  if (error instanceof ApplianceError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ApplianceError(
    'container_unhealthy',
    'container',
    `scoped container reconciliation failed: ${message}`,
  );
}

function appendReconcileCleanupFailure(
  original: ApplianceError,
  message: string,
): ApplianceError {
  return new ApplianceError(
    original.code,
    original.step,
    `${original.message}; ${message}`,
  );
}

function cleanupFailedScopedReconcile(
  loaded: LoadedApplianceConfig,
  runner: CommandRunner,
  capturedId: string | null,
  error: unknown,
): ApplianceError {
  const original = stableReconcileError(error);
  if (capturedId === null) {
    let state: ContainerState;
    try {
      state = inspectContainerState(loaded, runner);
    } catch (cleanupError) {
      const message =
        cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError);
      return appendReconcileCleanupFailure(
        original,
        `could not prove the container absent after failed scoped activation: ${message}`,
      );
    }
    if (state !== 'missing') {
      return appendReconcileCleanupFailure(
        original,
        `could not prove the container absent after failed scoped activation (status=${state})`,
      );
    }
  } else {
    let cleanup: CommandResult;
    try {
      cleanup = runner.run('docker', ['rm', '-f', capturedId]);
    } catch (cleanupError) {
      const message =
        cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError);
      return appendReconcileCleanupFailure(
        original,
        `rollback of captured container ${capturedId} also failed: ${message}`,
      );
    }
    if (cleanup.status !== 0) {
      return appendReconcileCleanupFailure(
        original,
        `rollback of captured container ${capturedId} also failed`,
      );
    }
  }

  try {
    retireScopedCredentialMaterial(loaded);
  } catch (cleanupError) {
    const message =
      cleanupError instanceof Error
        ? cleanupError.message
        : String(cleanupError);
    return appendReconcileCleanupFailure(
      original,
      `credential-material cleanup after failed scoped activation also failed: ${message}`,
    );
  }
  return original;
}

/**
 * Reconcile the configured container onto one staged scoped generation and
 * return its immutable lease: validate the discriminated material and both
 * state boundaries first (mismatch/tamper fails with zero container calls),
 * inspect and down any existing container, recover an interrupted prior
 * activation, activate the stage, up with --no-default-auth and only the
 * exact projected material, then capture the container ID from the scoped
 * `docker run` stdout and verify it by direct inspection of that exact ID.
 *
 * A pre-activation inspect/down/recovery failure discards the owned staging
 * slot best-effort (the original typed error wins; active/recovery are never
 * touched). A post-up failure rolls back the captured ID directly — a
 * replacement under the configured name is never stopped — retaining the
 * original typed failure and appending any cleanup failure without values.
 * If activation succeeds but no immutable ID is returned, material is retired
 * only after the configured container is proved absent; otherwise it remains
 * available for safe operator recovery.
 */
export function reconcileScopedContainer(
  loaded: LoadedApplianceConfig,
  runner: CommandRunner,
  staged: StagedCredentialMaterial,
): ContainerLease {
  if (resolve(staged.stageDir) !== fixedScopedSlot(loaded, 'staging')) {
    throw scopedContainerFault(
      `staged material does not point at the fixed staging slot: ${staged.stageDir}`,
    );
  }
  requireScopedMaterialShape(
    loaded,
    'staged material',
    staged,
    staged.stageDir,
  );
  assertScopedCredentialStateBoundary(loaded);
  if (staged.kind === 'live') {
    assertCredentialBundleBoundary(loaded.config);
  }

  try {
    if (inspectContainerState(loaded, runner) !== 'missing') {
      downContainer(loaded, runner);
    }
    recoverScopedCredentialActivation(loaded);
  } catch (error) {
    // A pre-activation failure would otherwise abandon staged secrets in the
    // fixed slot; discard is best-effort and the original error wins.
    try {
      discardStagedCredentialMaterial(loaded);
    } catch {
      // Cleanup is best-effort by contract.
    }
    throw error;
  }

  const active = activateScopedCredentialMaterial(loaded, staged);

  let capturedId: string | null = null;
  try {
    const upResult = runner.run(
      evalsContainerPath(loaded),
      scopedUpContainerArgs(loaded, active),
    );
    requireContainerCommand(
      upResult,
      'container_unhealthy',
      'scoped container up failed',
    );
    const stdoutId = upResult.stdout.trim();
    if (stdoutId === '' || /\s/.test(stdoutId)) {
      throw new ApplianceError(
        'container_unhealthy',
        'container',
        'scoped up did not return a single non-blank container id on stdout',
      );
    }
    if (!/^[0-9a-f]{64}$/.test(stdoutId)) {
      // The lease id is used verbatim as the rollback target and the exec
      // identity, so a name-like or truncated token must never be blessed as
      // a container id: docker full ids are exactly 64 lowercase hex chars.
      throw new ApplianceError(
        'container_unhealthy',
        'container',
        `scoped up did not return a full 64-hex docker container id on stdout (expected 64 lowercase hex characters): ${stdoutId}`,
      );
    }
    capturedId = stdoutId;
    const imageId = inspectCapturedContainer(
      loaded,
      runner,
      capturedId,
      active,
    );
    return {
      name: loaded.config.container.name,
      id: capturedId,
      imageId,
      mountSignature: scopedMountSignature(loaded, active),
      credentialScope: active.credentialScope,
    };
  } catch (error) {
    throw cleanupFailedScopedReconcile(loaded, runner, capturedId, error);
  }
}

/**
 * Run one command in the leased container through the scoped wrapper exec
 * path: the wrapper verifies the configured name still resolves to the
 * lease's immutable ID and targets that ID.
 */
export function runInLeasedContainer(
  loaded: LoadedApplianceStateConfig,
  runner: CommandRunner,
  lease: ContainerLease,
  command: readonly string[],
  code: ApplianceErrorCode,
  action: string,
): CommandResult {
  const result = runner.run(
    evalsContainerPath(loaded),
    scopedExecContainerArgs(loaded, lease, command),
  );
  requireContainerCommand(result, code, action);
  return result;
}

/**
 * Whether the host docker supports `docker exec --env-file`, probed from
 * `docker exec --help`. Doctor reports this; preflight will require it
 * before credential evaluation, build, or container mutation at cutover.
 */
export function dockerExecEnvFileSupport(runner: CommandRunner): boolean {
  const result = runner.run('docker', ['exec', '--help']);
  return result.status === 0 && result.stdout.includes('--env-file');
}

export function requireDockerExecEnvFile(runner: CommandRunner): void {
  if (!dockerExecEnvFileSupport(runner)) {
    throw new ApplianceError(
      'container_unhealthy',
      'container',
      'docker exec does not support --env-file (probed via docker exec --help); scoped credential delivery requires it',
    );
  }
}

/**
 * The durable half of a lease: the identity a later liveness or cancellation
 * can verify. The in-memory scope is deliberately dropped — the job's
 * top-level credential_scope is the only persisted authority, so this shape
 * can never carry a second, divergent copy of it.
 */
export function leaseToJobContainerEvidence(
  lease: ContainerLease,
): JobContainerEvidence {
  return {
    name: lease.name,
    id: lease.id,
    image_id: lease.imageId,
    mount_signature: lease.mountSignature,
  };
}

/**
 * Reconstruct the one in-memory lease a scoped live job was bound to, from
 * its own record. Both halves must be present and unambiguous: a non-null,
 * single-token container id and a non-null top-level LIVE scope. A record
 * that predates scoped delivery (null scope), asserts zero material (empty
 * scope), or carries tampered/partial evidence cannot be turned back into
 * something runnable — callers report lost and never signal.
 */
export function liveLeaseFromJob(job: JobRecord): ContainerLease {
  const scope = job.credential_scope;
  if (scope === null) {
    throw scopedContainerFault(
      `job ${job.job_id} has no credential scope; it cannot be bound to a scoped container lease`,
    );
  }
  if (scope.kind !== 'live') {
    throw scopedContainerFault(
      `job ${job.job_id} asserts an empty credential scope; it cannot be bound to a scoped container lease`,
    );
  }
  const container = job.container;
  if (container === null) {
    throw scopedContainerFault(
      `job ${job.job_id} recorded no container evidence`,
    );
  }
  if (container.name.trim() === '') {
    throw scopedContainerFault(
      `job ${job.job_id} recorded a blank container name`,
    );
  }
  const id = container.id;
  if (id === null || id.trim() === '' || /\s/.test(id)) {
    throw scopedContainerFault(
      `job ${job.job_id} recorded no single-token container id`,
    );
  }
  if (container.mount_signature.trim() === '') {
    throw scopedContainerFault(
      `job ${job.job_id} recorded a blank container mount signature`,
    );
  }
  return {
    name: container.name,
    id,
    imageId: container.image_id,
    mountSignature: container.mount_signature,
    credentialScope: scope,
  };
}

/**
 * Reconstruct a grading lease from a recorded grading job.  Grading jobs do
 * not inherit the live subject authority: the top-level persisted scope must
 * be the grading variant and the caller must provide (or the job must carry)
 * the exact retained mount roots selected for that job.  The private
 * credential path is runtime-only and is never included in the public
 * container evidence or provenance record.
 */
export function gradingLeaseFromJob(
  job: Pick<JobRecord, 'job_id' | 'credential_scope' | 'container'>,
  mounts?: GradingMounts,
  gradingCredentialRoot?: string | null,
  evidenceMount?: GradingEvidenceMount | null,
): GradingContainerLease {
  const scope = job.credential_scope;
  if (scope === null || scope.kind !== 'grading') {
    throw scopedContainerFault(
      `job ${job.job_id} has no grading credential scope; it cannot be bound to a grading container lease`,
    );
  }
  const container = job.container;
  if (container === null) {
    throw scopedContainerFault(
      `job ${job.job_id} recorded no grading container evidence`,
    );
  }
  if (
    container.name.trim() === '' ||
    container.id === null ||
    container.id.trim() === '' ||
    /\s/.test(container.id) ||
    !/^[0-9a-f]{64}$/.test(container.id)
  ) {
    throw scopedContainerFault(
      `job ${job.job_id} recorded no single full container id for grading`,
    );
  }
  if (container.mount_signature.trim() === '') {
    throw scopedContainerFault(
      `job ${job.job_id} recorded a blank grading container mount signature`,
    );
  }
  // Task 9 records the mount roots alongside its grading lease.  Accept the
  // optional argument during the handoff so older in-memory callers can fail
  // closed until those fields are present, without fabricating paths here.
  const recorded = container as typeof container & {
    grading_mounts?: GradingMounts;
    grading_evidence_mount?: GradingEvidenceMount | null;
  };
  const selectedMounts = mounts ?? recorded.grading_mounts;
  if (selectedMounts === undefined) {
    throw scopedContainerFault(
      `job ${job.job_id} recorded no grading mount roots; refusing lease recovery`,
    );
  }
  // The private credential root is runtime-only. Recovery can still return a
  // fixed-ID lease with a null root after material removal; lifecycle callers
  // need only the recorded identity, scope, and public mount topology.
  const selectedCredentialRoot = gradingCredentialRoot ?? null;
  const checkedMounts = GradingMountsSchema.parse(selectedMounts);
  const selectedEvidence =
    evidenceMount === undefined
      ? (recorded.grading_evidence_mount ?? null)
      : evidenceMount;
  const checkedEvidence =
    selectedEvidence === null
      ? null
      : GradingEvidenceMountSchema.parse(selectedEvidence);
  if (checkedEvidence === null) {
    throw scopedContainerFault(
      `job ${job.job_id} recorded no normalized grading evidence mount; refusing lease recovery`,
    );
  }
  return {
    name: container.name,
    id: container.id,
    imageId: container.image_id,
    mountSignature: container.mount_signature,
    credentialScope: scope,
    gradingMounts: checkedMounts,
    gradingEvidenceMount: checkedEvidence,
    gradingCredentialRoot: selectedCredentialRoot,
  };
}
