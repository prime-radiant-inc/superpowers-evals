import { expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  CommandOptions,
  CommandResult,
  CommandRunner,
} from '../src/agents/command-runner.ts';
import * as containerModule from '../src/appliance/container.ts';
import {
  type ContainerLease,
  dockerExecEnvFileSupport,
  evalsContainerPath,
  gradingLeaseFromJob,
  leaseToJobContainerEvidence,
  liveLeaseFromJob,
  type RecordedLifecycleOperation,
  reconcileGradingContainer,
  reconcileScopedContainer,
  requireDockerExecEnvFile,
  runInLeasedContainer,
  runRecordedContainerLifecycle,
  scopedExecContainerArgs,
  scopedUpContainerArgs,
} from '../src/appliance/container.ts';
import {
  type EmptyStagedCredentialMaterial,
  type LiveActiveCredentialMaterial,
  type LiveStagedCredentialMaterial,
  type StagedCredentialMaterial,
  stageLiveCredentialMaterial,
  stageProbeCredentialMaterial,
} from '../src/appliance/credential-scope.ts';
import { ApplianceError } from '../src/appliance/errors.ts';
import type {
  GradingCredentialScope,
  GradingEvidenceMount,
  GradingMounts,
  JobRecord,
  LoadedApplianceConfig,
  LoadedApplianceStateConfig,
} from '../src/appliance/types.ts';
import {
  EMPTY_CREDENTIAL_SCOPE,
  type LiveCredentialScope,
} from '../src/credentials/scope.ts';

const REPO = resolve(import.meta.dir, '..');

const CURRENT_ID =
  'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

class FakeRunner implements CommandRunner {
  calls: {
    command: string;
    args: readonly string[];
    options?: CommandOptions;
  }[] = [];

  inspectId: string | null = CURRENT_ID;
  inspectStatus = 0;
  execResult: CommandResult = { status: 0, stdout: '', stderr: '' };

  run(
    command: string,
    args: readonly string[],
    options?: CommandOptions,
  ): CommandResult {
    this.calls.push(
      options === undefined ? { command, args } : { command, args, options },
    );
    if (
      command === 'docker' &&
      args[0] === 'container' &&
      args[1] === 'inspect'
    ) {
      if (this.inspectStatus !== 0 || this.inspectId === null) {
        return { status: 1, stdout: '', stderr: 'no such container\n' };
      }
      return {
        status: 0,
        stdout: JSON.stringify([{ Id: this.inspectId, Image: 'img-1' }]),
        stderr: '',
      };
    }
    if (command === 'docker' && args[0] === 'exec') {
      return this.execResult;
    }
    return { status: 0, stdout: '', stderr: '' };
  }
}

// A structural state config literal — the recorded lifecycle primitive must
// compile and run against a value that carries NO bundle metadata at all.
function stateLoaded(): LoadedApplianceStateConfig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-cont-')));
  return {
    configPath: join(root, 'appliance.json'),
    config: {
      root,
      evals: { path: join(root, 'evals'), remote: 'origin', ref: 'main' },
      superpowers: { path: join(root, 'superpowers'), remote: 'origin' },
      gauntlet: { path: join(root, 'gauntlet'), remote: 'origin', ref: 'main' },
      credential_bundle: {
        name: 'blessed',
        path: join(root, 'credentials/blessed'),
      },
      container: {
        name: 'quorum-appliance',
        results_root: join(root, 'evals/results'),
      },
    },
    paths: {
      jobs: join(root, 'state/jobs'),
      locks: join(root, 'state/locks'),
      provenance: join(root, 'state/provenance'),
    },
  };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

test('current-ID probe issues exactly one inspect and one fixed docker exec', () => {
  const loaded = stateLoaded();
  const runner = new FakeRunner();
  runner.execResult = { status: 0, stdout: '', stderr: '' };

  const result = runRecordedContainerLifecycle(
    loaded,
    runner,
    { name: 'quorum-appliance', id: CURRENT_ID },
    'probe-process-group',
    456,
  );

  expect(result.status).toBe(0);
  expect(runner.calls).toEqual([
    { command: 'docker', args: ['container', 'inspect', 'quorum-appliance'] },
    {
      command: 'docker',
      args: ['exec', CURRENT_ID, 'bash', '-c', 'kill -0 -- -456'],
    },
  ]);
});

test('current-ID interrupt issues the fixed SIGINT exec against the immutable id', () => {
  const loaded = stateLoaded();
  const runner = new FakeRunner();

  runRecordedContainerLifecycle(
    loaded,
    runner,
    { name: 'quorum-appliance', id: CURRENT_ID },
    'interrupt-process-group',
    456,
  );

  expect(runner.calls[1]).toEqual({
    command: 'docker',
    args: ['exec', CURRENT_ID, 'bash', '-c', 'kill -INT -- -456'],
  });
  // No bundle, env-file, mount, or wrapper arguments anywhere near this seam.
  for (const call of runner.calls) {
    expect(call.command).toBe('docker');
    expect(call.args.join(' ')).not.toContain('--env-file');
    expect(call.args.join(' ')).not.toContain('--auth');
    expect(call.args.join(' ')).not.toContain('evals-container');
    expect(call.options).toBeUndefined();
  }
});

test('a replacement container id is refused after inspect with no exec', () => {
  const loaded = stateLoaded();
  const runner = new FakeRunner();
  runner.inspectId = 'replacement-id';

  const caught = captureError(() =>
    runRecordedContainerLifecycle(
      loaded,
      runner,
      { name: 'quorum-appliance', id: CURRENT_ID },
      'interrupt-process-group',
      456,
    ),
  );

  expect(caught).toBeInstanceOf(ApplianceError);
  expect(runner.calls).toHaveLength(1);
  expect(runner.calls[0]?.args).toEqual([
    'container',
    'inspect',
    'quorum-appliance',
  ]);
});

test('a missing or uninspectable configured container is refused with no exec', () => {
  const loaded = stateLoaded();
  const runner = new FakeRunner();
  runner.inspectStatus = 1;

  const caught = captureError(() =>
    runRecordedContainerLifecycle(
      loaded,
      runner,
      { name: 'quorum-appliance', id: CURRENT_ID },
      'probe-process-group',
      456,
    ),
  );

  expect(caught).toBeInstanceOf(ApplianceError);
  expect(runner.calls).toHaveLength(1);
});

test('invalid identity, pgid, or operation is refused before any runner call', () => {
  const loaded = stateLoaded();
  const invalid: {
    name: string;
    id: string;
    op: RecordedLifecycleOperation;
    pgid: number;
  }[] = [
    // Blank and whitespace-only recorded IDs.
    { name: 'quorum-appliance', id: '', op: 'probe-process-group', pgid: 456 },
    {
      name: 'quorum-appliance',
      id: '   ',
      op: 'interrupt-process-group',
      pgid: 456,
    },
    // Recorded/configured name mismatch.
    {
      name: 'other-container',
      id: CURRENT_ID,
      op: 'probe-process-group',
      pgid: 456,
    },
    // Unsafe process group ids.
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'probe-process-group',
      pgid: 0,
    },
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'probe-process-group',
      pgid: 1,
    },
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'interrupt-process-group',
      pgid: -456,
    },
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'probe-process-group',
      pgid: 456.5,
    },
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'probe-process-group',
      pgid: Number.NaN,
    },
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'interrupt-process-group',
      pgid: Number.POSITIVE_INFINITY,
    },
    // A cast unknown operation fails the runtime-exhaustive switch.
    {
      name: 'quorum-appliance',
      id: CURRENT_ID,
      op: 'kill-everything' as RecordedLifecycleOperation,
      pgid: 456,
    },
  ];

  for (const { name, id, op, pgid } of invalid) {
    const runner = new FakeRunner();
    const caught = captureError(() =>
      runRecordedContainerLifecycle(loaded, runner, { name, id }, op, pgid),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect(runner.calls).toHaveLength(0);
  }
});

// --- scoped container primitives (F13 Task 3) -------------------------------

const SCOPED_ID =
  'c0ffee0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

interface ScopedFixture {
  readonly root: string;
  readonly loaded: LoadedApplianceConfig;
  readonly bundleDir: string;
  readonly scopedRoot: string;
  readonly stagingDir: string;
  readonly activeDir: string;
  readonly recoveryDir: string;
}

// Canonical (realpath) fixture root mirroring the credential-scope test
// fixture: every boundary walk is no-follow and macOS tmpdir traverses /var
// symlinks. Optional relative overrides build the hostile-topology variants.
function makeScopedFixture(
  overrides: {
    readonly evals?: string;
    readonly bundle?: string;
    // Seeds a minimal, corpus-derived credential corpus
    // (coding-agents/<agent>.yaml + credentials.yaml) so the scope can be
    // canonically rederived from the evals repo during reconciliation.
    readonly corpus?: readonly {
      readonly agent: string;
      readonly credential: string;
      readonly credentialBody: string;
    }[];
  } = {},
): ScopedFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-scont-')));
  const evalsRel = overrides.evals ?? 'evals';
  const bundleRel = overrides.bundle ?? 'credentials/blessed';
  for (const dir of [
    `${evalsRel}/results`,
    'superpowers',
    'gauntlet',
    bundleRel,
    'state',
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  if (overrides.corpus !== undefined) {
    const corpusDir = join(root, evalsRel, 'coding-agents');
    mkdirSync(corpusDir, { recursive: true });
    const credentials: string[] = [];
    for (const entry of overrides.corpus) {
      copyFileSync(
        join(REPO, 'coding-agents', `${entry.agent}.yaml`),
        join(corpusDir, `${entry.agent}.yaml`),
      );
      credentials.push(`  ${entry.credential}:\n${entry.credentialBody}`);
    }
    writeFileSync(
      join(root, evalsRel, 'credentials.yaml'),
      `# minimal corpus-derived registry (name -> record at the top level)\n${credentials.join('\n')}\n`,
    );
  }
  const bundleDir = join(root, bundleRel);
  const loaded: LoadedApplianceConfig = {
    configPath: join(root, 'appliance.json'),
    config: {
      root,
      evals: { path: join(root, evalsRel), remote: 'origin', ref: 'main' },
      superpowers: { path: join(root, 'superpowers'), remote: 'origin' },
      gauntlet: { path: join(root, 'gauntlet'), remote: 'origin', ref: 'main' },
      credential_bundle: { name: 'blessed', path: bundleDir },
      container: {
        name: 'quorum-appliance',
        results_root: join(root, evalsRel, 'results'),
      },
    },
    bundle: {
      bundle_id: 'blessed-x',
      rotated_at: '2026-06-18T00:00:00Z',
      providers: [],
      note: '',
    },
    paths: {
      jobs: join(root, 'state/jobs'),
      locks: join(root, 'state/locks'),
      provenance: join(root, 'state/provenance'),
    },
  };
  const scopedRoot = join(root, 'state/credentials-scoped');
  return {
    root,
    loaded,
    bundleDir,
    scopedRoot,
    stagingDir: join(scopedRoot, 'staging'),
    activeDir: join(scopedRoot, 'active'),
    recoveryDir: join(scopedRoot, 'recovery'),
  };
}

// A scoped fixture carrying the minimal corpus-derived gemini OAuth pair
// (gemini × gemini_default), so staged live generations bind canonically.
function makeGeminiCorpusFixture(
  overrides: Parameters<typeof makeScopedFixture>[0] = {},
): ScopedFixture {
  return makeScopedFixture({
    ...overrides,
    corpus: [
      {
        agent: 'gemini',
        credential: GEMINI_CORPUS_CREDENTIAL,
        credentialBody: GEMINI_CORPUS_CREDENTIAL_BODY,
      },
    ],
  });
}

const SCOPED_ENV_LINES: readonly string[] = [
  "ANTHROPIC_API_KEY='agent-anthropic-key'",
  "GEMINI_API_KEY='agent-gemini-key'",
  "COPILOT_GITHUB_TOKEN='agent-copilot-token'",
  "GH_TOKEN='agent-gh-token'",
  "OPENAI_API_KEY='agent-openai-key'",
  "QUORUM_GRADER_ANTHROPIC_API_KEY='grader-anthropic-key'",
  "QUORUM_GRADER_ANTHROPIC_BASE_URL='https://gateway.example/v1'",
  "HTTPS_PROXY='http://proxy.example:8080'",
];

function writeScopedTree(base: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(base, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}

// The container-side destination the wrapper mounts each projected auth
// name at (kimi deliberately maps to /auth/kimi-code).
const AUTH_MOUNT_DEST: Readonly<Record<string, string>> = {
  codex: '/auth/codex',
  gemini: '/auth/gemini',
  kimi: '/auth/kimi-code',
  pi: '/auth/pi',
};

interface FakeInspectMount {
  readonly Type: 'bind';
  readonly Source: string;
  readonly Destination: string;
  readonly RW: boolean;
}

// The mount topology a correct scoped up produces: the active agent env file
// read-only at /run/evals/credentials.env plus each asserted auth directory
// read-only at its fixed destination.
function scopedInspectMounts(spec: {
  readonly envFile: string;
  readonly auth?: readonly { name: string; path: string }[];
  readonly extra?: readonly FakeInspectMount[];
}): FakeInspectMount[] {
  const mounts: FakeInspectMount[] = [
    {
      Type: 'bind',
      Source: spec.envFile,
      Destination: '/run/evals/credentials.env',
      RW: false,
    },
  ];
  for (const mount of spec.auth ?? []) {
    mounts.push({
      Type: 'bind',
      Source: mount.path,
      Destination: AUTH_MOUNT_DEST[mount.name] ?? `/auth/${mount.name}`,
      RW: false,
    });
  }
  mounts.push(...(spec.extra ?? []));
  return mounts;
}

function envOnlyMounts(fx: ScopedFixture): FakeInspectMount[] {
  return scopedInspectMounts({
    envFile: join(fx.activeDir, 'agent.env'),
  });
}

function geminiLiveMounts(fx: ScopedFixture): FakeInspectMount[] {
  return scopedInspectMounts({
    envFile: join(fx.activeDir, 'agent.env'),
    auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
  });
}

function seedGeminiBundle(fx: ScopedFixture, salt = ''): void {
  writeScopedTree(fx.bundleDir, {
    'metadata.json': JSON.stringify({
      bundle_id: 'blessed-x',
      rotated_at: '2026-06-18T00:00:00Z',
      providers: [],
    }),
    'credentials.env': `${SCOPED_ENV_LINES.join('\n')}\n`,
    'gemini/oauth_creds.json': JSON.stringify({
      access_token: `gem-access${salt}`,
      refresh_token: `gem-refresh${salt}`,
    }),
    'gemini/google_accounts.json': JSON.stringify({
      accounts: [{ email: 'user@example.com' }],
    }),
  });
}

const GEMINI_OAUTH_SCOPE: LiveCredentialScope = {
  schemaVersion: 1,
  kind: 'live',
  agent: 'gemini',
  runtimeFamily: 'gemini',
  credential: 'gemini_cred',
  agentEnv: [],
  geminiAuthType: 'oauth-personal',
  oauth: { kind: 'gemini', mountName: 'gemini' },
};

// A gemini OAuth scope that CANONICALLY rederives from the fixture's
// corpus-derived registry (gemini × gemini_oauth_fx — the corpus itself has
// no gemini OAuth credential, so the fixture carries a synthetic oauth
// entry modeled on the real antigravity/kimi oauth bodies): the exact live
// shape the resolver returns for that pair.
const GEMINI_CORPUS_CREDENTIAL = 'gemini_oauth_fx';
function geminiCorpusScope(): LiveCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'live',
    agent: 'gemini',
    runtimeFamily: 'gemini',
    credential: GEMINI_CORPUS_CREDENTIAL,
    agentEnv: [],
    geminiAuthType: 'oauth-personal',
    oauth: { kind: 'gemini', mountName: 'gemini' },
  };
}

const GEMINI_CORPUS_CREDENTIAL_BODY = `    model: gemini-2.5-pro\n    api: gemini\n    auth: oauth\n    harnesses: [gemini]\n`;

// A schema-valid gemini API-key credential whose explicit api_key_env is
// GEMINI_AUTH_TYPE itself, so the canonical stage carries TWO assignments to
// that destination: the projected credential value first and the derived
// mode last (the shell makes the last assignment runtime-authoritative).
// Staging only succeeds when the bundle value equals the derived mode (the
// projector's contradiction check), so both canonical lines carry
// 'gemini-api-key'.
const GEMINI_KEY_AUTHTYPE_CREDENTIAL = 'gemini_key_authtype_fx';
const GEMINI_KEY_AUTHTYPE_CREDENTIAL_BODY = `    model: gemini-2.5-pro\n    api: gemini\n    auth: api-key\n    api_key_env: GEMINI_AUTH_TYPE\n    harnesses: [gemini]\n`;
function geminiKeyAuthtypeScope(): LiveCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'live',
    agent: 'gemini',
    runtimeFamily: 'gemini',
    credential: GEMINI_KEY_AUTHTYPE_CREDENTIAL,
    agentEnv: [
      {
        destinationName: 'GEMINI_AUTH_TYPE',
        sourceNames: ['GEMINI_AUTH_TYPE'],
      },
    ],
    geminiAuthType: 'gemini-api-key',
    oauth: null,
  };
}

function makeGeminiKeyAuthtypeFixture(): ScopedFixture {
  return makeScopedFixture({
    corpus: [
      {
        agent: 'gemini',
        credential: GEMINI_KEY_AUTHTYPE_CREDENTIAL,
        credentialBody: GEMINI_KEY_AUTHTYPE_CREDENTIAL_BODY,
      },
    ],
  });
}

function seedGeminiKeyAuthtypeBundle(fx: ScopedFixture): void {
  writeScopedTree(fx.bundleDir, {
    'metadata.json': JSON.stringify({
      bundle_id: 'blessed-x',
      rotated_at: '2026-06-18T00:00:00Z',
      providers: [],
    }),
    'credentials.env': `${SCOPED_ENV_LINES.join('\n')}\nGEMINI_AUTH_TYPE='gemini-api-key'\n`,
  });
}

const GEMINI_KEY_AUTHTYPE_CANONICAL_ENV =
  "GEMINI_AUTH_TYPE='gemini-api-key'\nGEMINI_AUTH_TYPE='gemini-api-key'\n";

// A corpus-derived pi OAuth pair: provider pinned on the credential record.
const PI_CORPUS_CREDENTIAL = 'pi_default';
const PI_CORPUS_CREDENTIAL_BODY = `    provider: openai-codex\n    model: gpt-5.5\n    auth: oauth\n    harnesses: [pi]\n`;
function piCorpusScope(provider: string): LiveCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'live',
    agent: 'pi',
    runtimeFamily: 'pi',
    credential: PI_CORPUS_CREDENTIAL,
    agentEnv: [],
    geminiAuthType: null,
    oauth: { kind: 'pi', mountName: 'pi', provider },
  };
}

// The minimal credential-body shape for an api-key credential with an
// explicit destination (claude: CLAUDE_CODE_OAUTH_TOKEN for opus5_sub — see
// CONVENTIONAL_API_KEY_ENV / claudeOAuth in scope.ts).
const CLAUDE_CORPUS_CREDENTIAL = 'opus5_sub';
const CLAUDE_CORPUS_CREDENTIAL_BODY = `    model: claude-opus-5\n    api: anthropic\n    auth: oauth\n    harnesses: [claude]\n`;
function claudeCorpusScope(destination: string): LiveCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'live',
    agent: 'claude',
    runtimeFamily: 'claude',
    credential: CLAUDE_CORPUS_CREDENTIAL,
    agentEnv: [{ destinationName: destination, sourceNames: [destination] }],
    geminiAuthType: null,
    oauth: null,
  };
}

// The multi-pair fixture corpus for the field-by-field signature test. Every
// scope below is the EXACT canonical rederivation of its pair, so each
// comparison isolates one field of the signature payload.
const SIGNATURE_CORPUS = [
  {
    agent: 'gemini',
    credential: GEMINI_CORPUS_CREDENTIAL,
    credentialBody: GEMINI_CORPUS_CREDENTIAL_BODY,
  },
  {
    agent: 'antigravity',
    credential: 'antigravity_default',
    credentialBody:
      '    model: gemini-code-assist\n    auth: oauth\n    harnesses: [antigravity]\n',
  },
  {
    agent: 'pi',
    credential: 'pi_oauth_openai_fx',
    credentialBody:
      '    provider: openai-codex\n    model: gpt-5.5\n    auth: oauth\n    harnesses: [pi]\n',
  },
  {
    agent: 'pi',
    credential: 'pi_oauth_anthropic_fx',
    credentialBody:
      '    provider: anthropic\n    model: claude-opus-5\n    auth: oauth\n    harnesses: [pi]\n',
  },
  {
    agent: 'pi',
    credential: 'pi_key_openai_fx',
    credentialBody:
      '    model: gpt-5.5\n    api: openai-chat\n    api_key_env: OPENAI_API_KEY\n    harnesses: [pi]\n',
  },
  {
    agent: 'pi',
    credential: 'pi_key_openrouter_fx',
    credentialBody:
      '    model: glm-5.2\n    api: openai-chat\n    api_key_env: OPENROUTER_API_KEY\n    harnesses: [pi]\n',
  },
] as const;

function signatureScope(
  agent: string,
  credential: string,
  overrides: Partial<LiveCredentialScope> = {},
): LiveCredentialScope {
  const base: Record<string, LiveCredentialScope> = {
    'gemini × gemini_oauth_fx': {
      schemaVersion: 1,
      kind: 'live',
      agent: 'gemini',
      runtimeFamily: 'gemini',
      credential: 'gemini_oauth_fx',
      agentEnv: [],
      geminiAuthType: 'oauth-personal',
      oauth: { kind: 'gemini', mountName: 'gemini' },
    },
    'antigravity × antigravity_default': {
      schemaVersion: 1,
      kind: 'live',
      agent: 'antigravity',
      runtimeFamily: 'antigravity',
      credential: 'antigravity_default',
      agentEnv: [],
      geminiAuthType: null,
      oauth: { kind: 'antigravity', mountName: 'gemini' },
    },
    'pi × pi_oauth_openai_fx': {
      schemaVersion: 1,
      kind: 'live',
      agent: 'pi',
      runtimeFamily: 'pi',
      credential: 'pi_oauth_openai_fx',
      agentEnv: [],
      geminiAuthType: null,
      oauth: { kind: 'pi', mountName: 'pi', provider: 'openai-codex' },
    },
    'pi × pi_oauth_anthropic_fx': {
      schemaVersion: 1,
      kind: 'live',
      agent: 'pi',
      runtimeFamily: 'pi',
      credential: 'pi_oauth_anthropic_fx',
      agentEnv: [],
      geminiAuthType: null,
      oauth: { kind: 'pi', mountName: 'pi', provider: 'anthropic' },
    },
    'pi × pi_key_openai_fx': {
      schemaVersion: 1,
      kind: 'live',
      agent: 'pi',
      runtimeFamily: 'pi',
      credential: 'pi_key_openai_fx',
      agentEnv: [
        { destinationName: 'OPENAI_API_KEY', sourceNames: ['OPENAI_API_KEY'] },
      ],
      geminiAuthType: null,
      oauth: null,
    },
    'pi × pi_key_openrouter_fx': {
      schemaVersion: 1,
      kind: 'live',
      agent: 'pi',
      runtimeFamily: 'pi',
      credential: 'pi_key_openrouter_fx',
      agentEnv: [
        {
          destinationName: 'OPENROUTER_API_KEY',
          sourceNames: ['OPENROUTER_API_KEY'],
        },
      ],
      geminiAuthType: null,
      oauth: null,
    },
  };
  const key = `${agent} × ${credential}`;
  const scope = base[key];
  if (scope === undefined) {
    throw new Error(`no signature scope for ${key}`);
  }
  return { ...scope, ...overrides };
}

// Same agent/credential/mount as GEMINI_OAUTH_SCOPE but the Antigravity
// projector: identical mount name, disjoint projected file set. Used to
// prove a same-mount cross-scope swap cannot pass the boundary.
const ANTIGRAVITY_SAME_MOUNT_SCOPE: LiveCredentialScope = {
  schemaVersion: 1,
  kind: 'live',
  agent: 'gemini',
  runtimeFamily: 'gemini',
  credential: 'gemini_cred',
  agentEnv: [],
  geminiAuthType: null,
  oauth: { kind: 'antigravity', mountName: 'gemini' },
};

// Two api-key scopes that differ ONLY in agentEnv (same agent, credential,
// destinations): identical trees, so any signature difference is attributable
// to the agentEnv projection alone.
function agentEnvKeyScope(destination: string): LiveCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'live',
    agent: 'probe-agent',
    runtimeFamily: 'probe-family',
    credential: 'probe_cred',
    agentEnv: [{ destinationName: destination, sourceNames: [destination] }],
    geminiAuthType: null,
    oauth: null,
  };
}

// A bundle carrying every OAuth delivery class so cross-scope and provider
// binding can be exercised on one fixture. Every value is a unique marker,
// distinct from every grader alias value in SCOPED_ENV_LINES.
function seedSharedAuthBundle(fx: ScopedFixture): void {
  writeScopedTree(fx.bundleDir, {
    'metadata.json': JSON.stringify({
      bundle_id: 'blessed-x',
      rotated_at: '2026-06-18T00:00:00Z',
      providers: [],
    }),
    'credentials.env': `${SCOPED_ENV_LINES.join('\n')}\nCLAUDE_CODE_OAUTH_TOKEN='claude-oauth-marker'\nOPENROUTER_API_KEY='openrouter-marker'\n`,
    'gemini/oauth_creds.json': JSON.stringify({
      access_token: 'gem-access',
      refresh_token: 'gem-refresh',
    }),
    'gemini/google_accounts.json': JSON.stringify({
      accounts: [{ email: 'user@example.com' }],
    }),
    'gemini/antigravity-cli/antigravity-oauth-token': 'agy-marker-token\n',
    'kimi-code/config.toml': 'model = "kimi"\n',
    'kimi-code/credentials/kimi-code.json': JSON.stringify({
      token: 'kimi-creds-marker',
    }),
    'kimi-code/oauth/kimi-code': 'kimi-oauth-marker\n',
    'pi/agent/auth.json': JSON.stringify({
      'openai-codex': { token: 'pi-codex-marker' },
      anthropic: { token: 'pi-anthropic-marker' },
    }),
  });
}

// Full recursive fingerprint (paths, kinds, modes, bytes) used to prove the
// cleanup path never touched a slot.
function fingerprintTree(dir: string): string {
  const lines: string[] = [];
  const record = (path: string, rel: string): void => {
    const stats = lstatSync(path);
    const kind = stats.isSymbolicLink()
      ? 'link'
      : stats.isDirectory()
        ? 'dir'
        : 'file';
    const hash =
      kind === 'file' ? Bun.SHA256.hash(readFileSync(path), 'hex') : '';
    lines.push(`${rel}|${kind}|${(stats.mode & 0o777).toString(8)}|${hash}`);
    if (kind === 'dir') {
      for (const entry of readdirSync(path).sort()) {
        record(join(path, entry), `${rel}/${entry}`);
      }
    }
  };
  record(dir, '.');
  return lines.join('\n');
}

class ScopedFakeRunner implements CommandRunner {
  calls: { command: string; args: readonly string[] }[] = [];

  statusStdout = 'quorum-appliance: missing\n';
  statusStatus = 0;
  downStatus = 0;
  upStdout = `${SCOPED_ID}\n`;
  upStatus = 0;
  rmStatus = 0;
  execResult: CommandResult = { status: 0, stdout: '', stderr: '' };
  // The Docker `container inspect` Mounts payload for the captured id. Real
  // docker reports the created container's actual bind mounts here; leaving
  // this empty models a container whose credential mounts are all wrong.
  mounts: FakeInspectMount[] = [];
  inspect: (target: string) => CommandResult = (target) => ({
    status: 0,
    stdout: JSON.stringify([
      { Id: target, Image: 'img-1', Mounts: this.mounts },
    ]),
    stderr: '',
  });

  run(command: string, args: readonly string[]): CommandResult {
    this.calls.push({ command, args });
    if (command === 'docker') {
      if (args[0] === 'container' && args[1] === 'inspect') {
        return this.inspect(args[2] ?? '');
      }
      if (args[0] === 'rm') {
        return {
          status: this.rmStatus,
          stdout: '',
          stderr: this.rmStatus === 0 ? '' : 'rm failed\n',
        };
      }
      return { status: 1, stdout: '', stderr: 'unexpected docker call\n' };
    }
    const last = args[args.length - 1] ?? '';
    if (last === 'status') {
      return {
        status: this.statusStatus,
        stdout: this.statusStdout,
        stderr: '',
      };
    }
    if (last === 'down') {
      return {
        status: this.downStatus,
        stdout: '',
        stderr: this.downStatus === 0 ? '' : 'down failed\n',
      };
    }
    if (last === 'up') {
      return {
        status: this.upStatus,
        stdout: this.upStdout,
        stderr: this.upStatus === 0 ? '' : 'up failed\n',
      };
    }
    if (args.includes('exec')) {
      return this.execResult;
    }
    return { status: 1, stdout: '', stderr: 'unexpected wrapper call\n' };
  }
}

const GRADING_ID = 'd'.repeat(64);
const GRADING_REPLACEMENT_ID = 'e'.repeat(64);

const GRADING_SCOPE: GradingCredentialScope = {
  schemaVersion: 1,
  kind: 'grading',
  agent: null,
  oauth: null,
  checks: [
    {
      check_id: 'judge-a',
      credential: 'judge_a',
      api_key_env: 'JUDGE_A_KEY',
      api: 'openai-chat',
      model: 'fixture-a',
      endpoint: 'https://grader.example/a',
    },
  ],
};

interface GradingRoots {
  readonly mounts: GradingMounts;
  readonly evidence: GradingEvidenceMount;
  readonly credentials: string;
}

function makeGradingRoots(fx: ScopedFixture): GradingRoots {
  const input = join(fx.root, 'grading-input');
  const output = join(fx.root, 'grading-output');
  const evidence = join(fx.root, 'grading-evidence');
  const credentials = join(fx.root, 'grading-credentials');
  for (const path of [input, output, evidence, credentials]) {
    mkdirSync(path, { recursive: true });
  }
  return {
    mounts: {
      inputHostRoot: input,
      inputContainerRoot: '/run/quorum/grading-input',
      gradesHostRoot: output,
      gradesContainerRoot: '/run/quorum/grading-output',
    },
    evidence: {
      evidenceHostRoot: evidence,
      evidenceContainerRoot: '/run/quorum/grading-evidence',
    },
    credentials,
  };
}

function gradingInspectMounts(
  fx: ScopedFixture,
  roots: GradingRoots,
  extra: readonly FakeInspectMount[] = [],
): FakeInspectMount[] {
  return [
    {
      Type: 'bind',
      Source: roots.mounts.inputHostRoot,
      Destination: '/run/quorum/grading-input',
      RW: false,
    },
    {
      Type: 'bind',
      Source: roots.mounts.gradesHostRoot,
      Destination: '/run/quorum/grading-output',
      RW: true,
    },
    {
      Type: 'bind',
      Source: fx.loaded.config.evals.path,
      Destination: '/workspace/evals',
      RW: false,
    },
    {
      Type: 'bind',
      Source: fx.loaded.config.superpowers.path,
      Destination: '/workspace/superpowers',
      RW: false,
    },
    {
      Type: 'bind',
      Source: fx.loaded.config.container.results_root,
      Destination: '/workspace/evals/results',
      RW: false,
    },
    {
      Type: 'bind',
      Source: roots.evidence.evidenceHostRoot,
      Destination: '/run/quorum/grading-evidence',
      RW: false,
    },
    {
      Type: 'bind',
      Source: roots.credentials,
      Destination: '/run/quorum/grading-credentials',
      RW: false,
    },
    ...extra,
  ];
}

function emptyActiveMaterial(fx: ScopedFixture) {
  return {
    kind: 'empty' as const,
    credentialScope: EMPTY_CREDENTIAL_SCOPE,
    root: fx.activeDir,
    agentEnvFile: join(fx.activeDir, 'agent.env'),
    supervisorExecEnvFile: null,
    authMounts: [] as const,
  };
}

function liveActiveMaterial(fx: ScopedFixture): LiveActiveCredentialMaterial {
  return {
    kind: 'live',
    credentialScope: GEMINI_OAUTH_SCOPE,
    root: fx.activeDir,
    agentEnvFile: join(fx.activeDir, 'agent.env'),
    supervisorExecEnvFile: join(fx.activeDir, 'supervisor.exec.env'),
    authMounts: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
  };
}

function emptyStagedLiteral(fx: ScopedFixture): EmptyStagedCredentialMaterial {
  return {
    kind: 'empty',
    credentialScope: EMPTY_CREDENTIAL_SCOPE,
    stageDir: fx.stagingDir,
    agentEnvFile: join(fx.stagingDir, 'agent.env'),
    supervisorExecEnvFile: null,
    authMounts: [],
  };
}

function liveStagedLiteral(fx: ScopedFixture): LiveStagedCredentialMaterial {
  return {
    kind: 'live',
    // The corpus-backed gemini scope, so the material passes the complete
    // scope-to-payload binding and the failure under test is the bundle
    // boundary, not the binding.
    credentialScope: geminiCorpusScope(),
    stageDir: fx.stagingDir,
    agentEnvFile: join(fx.stagingDir, 'agent.env'),
    supervisorExecEnvFile: join(fx.stagingDir, 'supervisor.exec.env'),
    authMounts: [{ name: 'gemini', path: join(fx.stagingDir, 'auth/gemini') }],
  };
}

function scopedLease(
  fx: ScopedFixture,
  overrides: Partial<ContainerLease> = {},
): ContainerLease {
  return {
    name: fx.loaded.config.container.name,
    id: SCOPED_ID,
    imageId: 'img-1',
    mountSignature: 'a'.repeat(64),
    credentialScope: EMPTY_CREDENTIAL_SCOPE,
    ...overrides,
  };
}

function expectedScopedUpArgs(
  fx: ScopedFixture,
  authArgs: readonly string[] = [],
): string[] {
  return [
    '--name',
    'quorum-appliance',
    '--superpowers-root',
    join(fx.root, 'superpowers'),
    '--env-file',
    join(fx.activeDir, 'agent.env'),
    '--no-default-auth',
    ...authArgs,
    'up',
  ];
}

function expectContainerError(
  caught: unknown,
  fragment: string,
): ApplianceError {
  expect(caught).toBeInstanceOf(ApplianceError);
  const err = caught as ApplianceError;
  expect(err.message).toContain(fragment);
  return err;
}

test('reconcileGradingContainer captures the fixed id and exact read-only grading topology', () => {
  const fx = makeScopedFixture();
  const roots = makeGradingRoots(fx);
  const runner = new ScopedFakeRunner();
  runner.upStdout = `${GRADING_ID}\n`;
  runner.mounts = gradingInspectMounts(fx, roots);

  const lease = reconcileGradingContainer(
    fx.loaded,
    runner,
    GRADING_SCOPE,
    roots.mounts,
    roots.credentials,
    roots.evidence,
  );

  expect(lease.id).toBe(GRADING_ID);
  expect(lease.credentialScope).toEqual(GRADING_SCOPE);
  expect(lease.gradingMounts).toEqual({
    ...roots.mounts,
    inputHostRoot: realpathSync(roots.mounts.inputHostRoot),
    gradesHostRoot: realpathSync(roots.mounts.gradesHostRoot),
  });
  expect(lease.gradingEvidenceMount).toEqual({
    ...roots.evidence,
    evidenceHostRoot: realpathSync(roots.evidence.evidenceHostRoot),
  });
  expect(lease.gradingCredentialRoot).toBe(realpathSync(roots.credentials));
  expect(runner.calls).toEqual([
    {
      command: evalsContainerPath(fx.loaded),
      args: ['--name', 'quorum-appliance', 'status'],
    },
    {
      command: evalsContainerPath(fx.loaded),
      args: [
        '--name',
        'quorum-appliance',
        '--superpowers-root',
        join(fx.root, 'superpowers'),
        '--grading-input',
        realpathSync(roots.mounts.inputHostRoot),
        '--grading-output',
        realpathSync(roots.mounts.gradesHostRoot),
        '--grading-evidence',
        realpathSync(roots.evidence.evidenceHostRoot),
        '--grading-credentials',
        realpathSync(roots.credentials),
        'up',
      ],
    },
    {
      command: 'docker',
      args: ['container', 'inspect', GRADING_ID],
    },
  ]);
});

test('grading reconciliation refuses observed mismatch, writable aliases, and replacement ids with captured-id rollback', () => {
  const cases: readonly {
    readonly fragment: string;
    readonly observed: (
      fx: ScopedFixture,
      roots: GradingRoots,
    ) => FakeInspectMount[];
    readonly replacement?: boolean;
  }[] = [
    {
      fragment: '/run/quorum/grading-output mount must be writable',
      observed: (fx, roots) =>
        gradingInspectMounts(fx, roots).map((mount) =>
          mount.Destination === '/run/quorum/grading-output'
            ? { ...mount, RW: false }
            : mount,
        ),
    },
    {
      fragment: 'writable mount overlapping retained grading input',
      observed: (fx, roots) =>
        gradingInspectMounts(fx, roots, [
          {
            Type: 'bind',
            Source: roots.mounts.inputHostRoot,
            Destination: '/run/quorum/unexpected-input-alias',
            RW: true,
          },
        ]),
    },
    {
      fragment: 'identified a different container',
      replacement: true,
      observed: () => [],
    },
  ];

  for (const item of cases) {
    const fx = makeScopedFixture();
    const roots = makeGradingRoots(fx);
    const runner = new ScopedFakeRunner();
    runner.upStdout = `${GRADING_ID}\n`;
    runner.mounts = item.observed(fx, roots);
    if (item.replacement === true) {
      runner.inspect = (_target) => ({
        status: 0,
        stdout: JSON.stringify([
          { Id: GRADING_REPLACEMENT_ID, Image: 'img-1', Mounts: [] },
        ]),
        stderr: '',
      });
    }

    const caught = captureError(() =>
      reconcileGradingContainer(
        fx.loaded,
        runner,
        GRADING_SCOPE,
        roots.mounts,
        roots.credentials,
        roots.evidence,
      ),
    );

    const error = expectContainerError(caught, item.fragment);
    expect(error.code).toBe('container_unhealthy');
    expect(runner.calls.at(-1)).toEqual({
      command: 'docker',
      args: ['rm', '-f', GRADING_ID],
    });
  }
});

test('grading lease recovery and cancellation remain state-only after private material removal', () => {
  const fx = makeScopedFixture();
  const roots = makeGradingRoots(fx);
  const job: Pick<JobRecord, 'job_id' | 'credential_scope' | 'container'> = {
    job_id: 'job-grading-recovery',
    credential_scope: GRADING_SCOPE,
    container: {
      name: 'quorum-appliance',
      id: GRADING_ID,
      image_id: 'img-1',
      mount_signature: 'f'.repeat(64),
    },
  };
  rmSync(roots.credentials, { recursive: true, force: true });

  const lease = gradingLeaseFromJob(job, roots.mounts, null, roots.evidence);
  expect(lease.id).toBe(GRADING_ID);
  expect(lease.gradingCredentialRoot).toBeNull();
  expect(lease.gradingEvidenceMount).toEqual(roots.evidence);

  const runner = new FakeRunner();
  runner.inspectId = GRADING_ID;
  runRecordedContainerLifecycle(
    fx.loaded,
    runner,
    { name: lease.name, id: lease.id },
    'interrupt-process-group',
    456,
  );
  expect(runner.calls.at(-1)).toEqual({
    command: 'docker',
    args: ['exec', GRADING_ID, 'bash', '-c', 'kill -INT -- -456'],
  });
});

// --- scoped argument construction -------------------------------------------

test('scopedUpContainerArgs for asserted-empty material carries the empty env file, --no-default-auth, and zero auth mounts', () => {
  const fx = makeScopedFixture();
  const args = scopedUpContainerArgs(fx.loaded, emptyActiveMaterial(fx));
  expect(args).toEqual(expectedScopedUpArgs(fx));
});

test('scopedUpContainerArgs projects exactly the live auth mounts and never the supervisor path', () => {
  const fx = makeGeminiCorpusFixture();
  // A structurally complete active generation, so the boundary can bind the
  // projected tree and the scope to the payload.
  writeScopedTree(fx.activeDir, {
    'agent.env': "GEMINI_AUTH_TYPE='oauth-personal'\n",
    'supervisor.exec.env': 'QUORUM_GRADER_SOURCE_MODE=appliance-scoped\n',
    'auth/gemini/oauth_creds.json': '{}',
    'auth/gemini/google_accounts.json': '{}',
  });
  const active: LiveActiveCredentialMaterial = {
    kind: 'live',
    credentialScope: geminiCorpusScope(),
    root: fx.activeDir,
    agentEnvFile: join(fx.activeDir, 'agent.env'),
    supervisorExecEnvFile: join(fx.activeDir, 'supervisor.exec.env'),
    authMounts: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
  };
  const args = scopedUpContainerArgs(fx.loaded, active);
  expect(args).toEqual(
    expectedScopedUpArgs(fx, [
      '--auth',
      `gemini=${join(fx.activeDir, 'auth/gemini')}`,
    ]),
  );
  expect(args).not.toContain(active.supervisorExecEnvFile);
});

test('scopedUpContainerArgs rejects tampered active material', () => {
  const fx = makeScopedFixture();
  const live = liveActiveMaterial(fx);
  const tampered = [
    // Discriminant pairing: empty material cannot carry a live scope.
    { ...emptyActiveMaterial(fx), credentialScope: GEMINI_OAUTH_SCOPE },
    // Empty material cannot carry a supervisor file or mounts.
    {
      ...emptyActiveMaterial(fx),
      supervisorExecEnvFile: join(fx.activeDir, 'supervisor.exec.env'),
    },
    {
      ...emptyActiveMaterial(fx),
      authMounts: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
    },
    // Live material must pair with a live scope and its own oauth mounts.
    { ...live, credentialScope: EMPTY_CREDENTIAL_SCOPE },
    { ...live, supervisorExecEnvFile: null },
    { ...live, authMounts: [] },
    {
      ...live,
      authMounts: [{ name: 'codex', path: join(fx.activeDir, 'auth/codex') }],
    },
    { ...live, authMounts: [...live.authMounts, ...live.authMounts] },
    // Projected paths must stay under the active credential root.
    { ...live, agentEnvFile: join(fx.root, 'outside.env') },
    { ...live, supervisorExecEnvFile: join(fx.root, 'outside.exec.env') },
    {
      ...live,
      authMounts: [{ name: 'gemini', path: join(fx.root, 'evil-auth') }],
    },
  ];
  for (const active of tampered) {
    const caught = captureError(() =>
      scopedUpContainerArgs(
        fx.loaded,
        active as Parameters<typeof scopedUpContainerArgs>[1],
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
  }
});

test('scopedExecContainerArgs contains only name, expected immutable id, optional env file, exec, and the command', () => {
  const fx = makeScopedFixture();
  const lease = scopedLease(fx);
  expect(scopedExecContainerArgs(fx.loaded, lease, ['quorum', 'list'])).toEqual(
    [
      '--name',
      'quorum-appliance',
      '--expected-container-id',
      SCOPED_ID,
      'exec',
      'quorum',
      'list',
    ],
  );
  const supervisorFile = join(fx.activeDir, 'supervisor.exec.env');
  expect(
    scopedExecContainerArgs(fx.loaded, lease, ['quorum', 'run'], {
      execEnvFile: supervisorFile,
    }),
  ).toEqual([
    '--name',
    'quorum-appliance',
    '--expected-container-id',
    SCOPED_ID,
    '--exec-env-file',
    supervisorFile,
    'exec',
    'quorum',
    'run',
  ]);
});

test('scopedExecContainerArgs rejects invalid leases, commands, and env files', () => {
  const fx = makeScopedFixture();
  const invalid: {
    lease: ContainerLease;
    command: readonly string[];
    options?: { readonly execEnvFile?: string };
  }[] = [
    { lease: scopedLease(fx, { id: '' }), command: ['quorum'] },
    { lease: scopedLease(fx, { id: '   ' }), command: ['quorum'] },
    { lease: scopedLease(fx, { id: 'two words' }), command: ['quorum'] },
    {
      lease: scopedLease(fx, { name: 'other-container' }),
      command: ['quorum'],
    },
    { lease: scopedLease(fx), command: [] },
    {
      lease: scopedLease(fx),
      command: ['quorum'],
      options: { execEnvFile: 'relative/agent.env' },
    },
    {
      lease: scopedLease(fx),
      command: ['quorum'],
      options: { execEnvFile: '' },
    },
  ];
  for (const { lease, command, options } of invalid) {
    const caught = captureError(() =>
      scopedExecContainerArgs(fx.loaded, lease, command, options),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
  }
});

// --- reconcileScopedContainer -----------------------------------------------

test('reconcileScopedContainer activates an asserted-empty stage, captures the docker run id, and returns the scoped lease', () => {
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  const runner = new ScopedFakeRunner();
  runner.mounts = envOnlyMounts(fx);

  const lease = reconcileScopedContainer(fx.loaded, runner, staged);

  expect(lease.name).toBe('quorum-appliance');
  expect(lease.id).toBe(SCOPED_ID);
  expect(lease.imageId).toBe('img-1');
  expect(lease.credentialScope).toEqual(EMPTY_CREDENTIAL_SCOPE);
  expect(lease.mountSignature).toMatch(/^[a-f0-9]{64}$/);

  const wrapper = evalsContainerPath(fx.loaded);
  expect(runner.calls).toEqual([
    { command: wrapper, args: ['--name', 'quorum-appliance', 'status'] },
    { command: wrapper, args: expectedScopedUpArgs(fx) },
    { command: 'docker', args: ['container', 'inspect', SCOPED_ID] },
  ]);

  // The asserted-empty generation is active: an empty env file, no
  // supervisor env, no auth directories, and the staging slot is consumed.
  expect(existsSync(fx.stagingDir)).toBe(false);
  expect(readFileSync(join(fx.activeDir, 'agent.env'), 'utf8')).toBe('');
  expect(existsSync(join(fx.activeDir, 'supervisor.exec.env'))).toBe(false);
  expect(existsSync(join(fx.activeDir, 'auth'))).toBe(false);
});

test('reconcileScopedContainer downs an existing container, activates the live stage, and mounts exactly the projected auth directory', () => {
  const fx = makeGeminiCorpusFixture();
  seedGeminiBundle(fx);
  const staged = stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope());
  const runner = new ScopedFakeRunner();
  runner.statusStdout = 'quorum-appliance: exists, running\n';
  runner.mounts = geminiLiveMounts(fx);

  const lease = reconcileScopedContainer(fx.loaded, runner, staged);

  expect(lease.credentialScope).toEqual(geminiCorpusScope());
  const wrapper = evalsContainerPath(fx.loaded);
  expect(runner.calls).toEqual([
    { command: wrapper, args: ['--name', 'quorum-appliance', 'status'] },
    { command: wrapper, args: ['--name', 'quorum-appliance', 'down'] },
    {
      command: wrapper,
      args: expectedScopedUpArgs(fx, [
        '--auth',
        `gemini=${join(fx.activeDir, 'auth/gemini')}`,
      ]),
    },
    { command: 'docker', args: ['container', 'inspect', SCOPED_ID] },
  ]);
  const upArgs = runner.calls[2]?.args ?? [];
  expect(upArgs).not.toContain(join(fx.activeDir, 'supervisor.exec.env'));

  expect(existsSync(fx.stagingDir)).toBe(false);
  expect(existsSync(join(fx.activeDir, 'auth/gemini/oauth_creds.json'))).toBe(
    true,
  );
  expect(
    existsSync(join(fx.activeDir, 'auth/gemini/google_accounts.json')),
  ).toBe(true);
  expect(existsSync(join(fx.activeDir, 'supervisor.exec.env'))).toBe(true);
});

test('scope/material mismatch and tamper fail before any wrapper or docker call and never discard the stage', () => {
  const fx = makeScopedFixture();
  seedGeminiBundle(fx);
  const emptyStaged = stageProbeCredentialMaterial(fx.loaded);
  const emptyTampers = [
    { ...emptyStaged, credentialScope: GEMINI_OAUTH_SCOPE },
    {
      ...emptyStaged,
      supervisorExecEnvFile: join(fx.stagingDir, 'supervisor.exec.env'),
    },
    {
      ...emptyStaged,
      authMounts: [
        { name: 'gemini', path: join(fx.stagingDir, 'auth/gemini') },
      ],
    },
  ];
  for (const staged of emptyTampers) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(
        fx.loaded,
        runner,
        staged as unknown as StagedCredentialMaterial,
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect(runner.calls).toHaveLength(0);
    expect(existsSync(fx.stagingDir)).toBe(true);
  }

  const liveStaged = stageLiveCredentialMaterial(fx.loaded, GEMINI_OAUTH_SCOPE);
  const liveTampers = [
    { ...liveStaged, credentialScope: EMPTY_CREDENTIAL_SCOPE },
    { ...liveStaged, supervisorExecEnvFile: null },
    { ...liveStaged, authMounts: [] },
    {
      ...liveStaged,
      authMounts: [{ name: 'codex', path: join(fx.stagingDir, 'auth/codex') }],
    },
    {
      ...liveStaged,
      authMounts: [...liveStaged.authMounts, ...liveStaged.authMounts],
    },
    { ...liveStaged, agentEnvFile: join(fx.root, 'outside.env') },
    // A displaced stage dir with internally coherent paths must still be
    // refused before the container is touched.
    {
      ...liveStaged,
      stageDir: join(fx.root, 'state/evil-stage'),
      agentEnvFile: join(fx.root, 'state/evil-stage/agent.env'),
      supervisorExecEnvFile: join(
        fx.root,
        'state/evil-stage/supervisor.exec.env',
      ),
      authMounts: [
        { name: 'gemini', path: join(fx.root, 'state/evil-stage/auth/gemini') },
      ],
    },
  ];
  for (const staged of liveTampers) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(
        fx.loaded,
        runner,
        staged as unknown as StagedCredentialMaterial,
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect(runner.calls).toHaveLength(0);
    expect(existsSync(fx.stagingDir)).toBe(true);
  }
});

test('hostile scoped-state topology fails with zero wrapper or docker calls', () => {
  // Final symlink: state/credentials-scoped aliased elsewhere.
  const finalLink = makeScopedFixture();
  mkdirSync(join(finalLink.root, 'evil-scoped'));
  symlinkSync(join(finalLink.root, 'evil-scoped'), finalLink.scopedRoot);
  // Intermediate symlink: state itself aliased elsewhere.
  const midLink = makeScopedFixture();
  rmSync(join(midLink.root, 'state'), { recursive: true, force: true });
  mkdirSync(join(midLink.root, 'elsewhere/credentials-scoped'), {
    recursive: true,
  });
  symlinkSync(join(midLink.root, 'elsewhere'), join(midLink.root, 'state'));
  // Scoped credential state beneath the evals code mount.
  const underEvals = makeScopedFixture({ evals: 'state' });

  for (const fx of [finalLink, midLink, underEvals]) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, emptyStagedLiteral(fx)),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect(runner.calls).toHaveLength(0);
  }
});

test('a credential bundle beneath the results mount fails with zero wrapper or docker calls', () => {
  const fx = makeGeminiCorpusFixture({ bundle: 'evals/results/blessed' });
  // A structurally complete staged generation so validation reaches the
  // bundle boundary rather than failing on the projected tree shape or the
  // scope-to-payload binding.
  writeScopedTree(fx.stagingDir, {
    'agent.env': "GEMINI_AUTH_TYPE='oauth-personal'\n",
    'supervisor.exec.env': 'ANTHROPIC_API_KEY=grader\n',
    'auth/gemini/oauth_creds.json': '{}',
    'auth/gemini/google_accounts.json': '{}',
  });
  const runner = new ScopedFakeRunner();

  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, liveStagedLiteral(fx)),
  );

  // The bundle sits beneath BOTH the evals repo and the results root
  // (results_root is inside evals); the boundary reports the first overlap
  // in its fixed target order, so accept either code/results target label.
  const err = expectContainerError(caught, 'credential bundle overlaps');
  expect(err.message).toMatch(/evals repo|results root/);
  expect((caught as ApplianceError).code).toBe('config_invalid');
  expect(runner.calls).toHaveLength(0);
});

test('a pre-activation down failure discards only the staging slot and preserves the typed error and active/recovery bytes', () => {
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  writeScopedTree(fx.activeDir, { 'agent.env': 'PRIOR=1\n' });
  const activeBefore = fingerprintTree(fx.activeDir);
  const runner = new ScopedFakeRunner();
  runner.statusStdout = 'quorum-appliance: exists, running\n';
  runner.downStatus = 1;

  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, staged),
  );

  expect(caught).toBeInstanceOf(ApplianceError);
  expect((caught as ApplianceError).code).toBe('container_recreate_required');
  const wrapper = evalsContainerPath(fx.loaded);
  expect(runner.calls).toEqual([
    { command: wrapper, args: ['--name', 'quorum-appliance', 'status'] },
    { command: wrapper, args: ['--name', 'quorum-appliance', 'down'] },
  ]);
  expect(existsSync(fx.stagingDir)).toBe(false);
  expect(fingerprintTree(fx.activeDir)).toBe(activeBefore);
  expect(existsSync(fx.recoveryDir)).toBe(false);
});

test('a recovery refusal discards only the staging slot and preserves both generations byte-for-byte', () => {
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  writeScopedTree(fx.activeDir, { 'agent.env': 'ACTIVE=1\n' });
  writeScopedTree(fx.recoveryDir, { 'agent.env': 'RECOVERY=1\n' });
  const activeBefore = fingerprintTree(fx.activeDir);
  const recoveryBefore = fingerprintTree(fx.recoveryDir);
  const runner = new ScopedFakeRunner();

  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, staged),
  );

  expectContainerError(caught, 'both active and recovery');
  expect(runner.calls).toEqual([
    {
      command: evalsContainerPath(fx.loaded),
      args: ['--name', 'quorum-appliance', 'status'],
    },
  ]);
  expect(existsSync(fx.stagingDir)).toBe(false);
  expect(fingerprintTree(fx.activeDir)).toBe(activeBefore);
  expect(fingerprintTree(fx.recoveryDir)).toBe(recoveryBefore);
});

test('a scoped up that returns no container id fails typed with no rollback target', () => {
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  const runner = new ScopedFakeRunner();
  runner.upStdout = '';

  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, staged),
  );

  expectContainerError(caught, 'container id');
  expect((caught as ApplianceError).code).toBe('container_unhealthy');
  // No docker rm without a captured id. Reconciliation instead proves the
  // configured name absent before it retires the activated generation.
  expect(runner.calls).toHaveLength(3);
  expect(runner.calls[2]).toEqual({
    command: evalsContainerPath(fx.loaded),
    args: ['--name', 'quorum-appliance', 'status'],
  });
  expect(existsSync(fx.activeDir)).toBe(false);
  expect(runner.calls.some((call) => call.command === 'docker')).toBe(false);
});

test('a failed scoped up preserves active material when container absence cannot be proved', () => {
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  const runner = new ScopedFakeRunner();
  runner.statusStdout = 'quorum-appliance: exists, running\n';
  runner.upStatus = 1;

  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, staged),
  );

  const error = expectContainerError(caught, 'scoped container up failed');
  expect(error.message).toContain('could not prove the container absent');
  expect(
    runner.calls.filter(
      (call) =>
        call.command === evalsContainerPath(fx.loaded) &&
        call.args[call.args.length - 1] === 'status',
    ),
  ).toHaveLength(2);
  expect(existsSync(fx.activeDir)).toBe(true);
  expect(runner.calls.some((call) => call.command === 'docker')).toBe(false);
});

test('a scoped up that returns a name-like or non-64-hex token on stdout is refused typed', () => {
  const cases: { readonly label: string; readonly stdout: string }[] = [
    { label: 'container-name-like token', stdout: 'quorum-appliance\n' },
    { label: 'uppercase hex', stdout: `${SCOPED_ID.toUpperCase()}\n` },
    { label: 'truncated id', stdout: `${SCOPED_ID.slice(0, 63)}\n` },
    { label: 'oversized id', stdout: `${SCOPED_ID}a\n` },
    { label: 'multi-token', stdout: `${SCOPED_ID} extra\n` },
    { label: 'blank', stdout: '   \n' },
  ];
  for (const { stdout } of cases) {
    const fx = makeScopedFixture();
    const staged = stageProbeCredentialMaterial(fx.loaded);
    const runner = new ScopedFakeRunner();
    runner.upStdout = stdout;

    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    expect(caught).toBeInstanceOf(ApplianceError);
    const err = caught as ApplianceError;
    expect(err.code).toBe('container_unhealthy');
    expect(err.message).toMatch(
      /non-blank container id|full 64-hex docker container id/,
    );
    // No docker rollback on an unusable captured id. A second status proves
    // the container absent before the generation is retired.
    expect(runner.calls).toHaveLength(3);
    expect(runner.calls[2]).toEqual({
      command: evalsContainerPath(fx.loaded),
      args: ['--name', 'quorum-appliance', 'status'],
    });
    expect(existsSync(fx.activeDir)).toBe(false);
    expect(runner.calls.some((call) => call.command === 'docker')).toBe(false);
  }
});

test('malformed or replaced post-up inspection rolls back only the captured id, never the configured name', () => {
  const inspections: ((target: string) => CommandResult)[] = [
    () => ({ status: 1, stdout: '', stderr: 'no such container\n' }),
    () => ({ status: 0, stdout: 'not json', stderr: '' }),
    () => ({
      status: 0,
      stdout: JSON.stringify([{ Image: 'img-1' }]),
      stderr: '',
    }),
    () => ({
      status: 0,
      stdout: JSON.stringify([{ Id: 'different-id', Image: 'img-1' }]),
      stderr: '',
    }),
  ];
  for (const inspect of inspections) {
    const fx = makeScopedFixture();
    const staged = stageProbeCredentialMaterial(fx.loaded);
    const runner = new ScopedFakeRunner();
    runner.inspect = inspect;

    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    expect(caught).toBeInstanceOf(ApplianceError);
    const last = runner.calls[runner.calls.length - 1];
    expect(last).toEqual({ command: 'docker', args: ['rm', '-f', SCOPED_ID] });
    expect(existsSync(fx.activeDir)).toBe(false);
    // The configured name is never targeted after up: no wrapper down.
    const wrapper = evalsContainerPath(fx.loaded);
    expect(
      runner.calls.some(
        (call) =>
          call.command === wrapper &&
          call.args[call.args.length - 1] === 'down',
      ),
    ).toBe(false);
  }
});

test('a rollback failure is appended to the original typed error without masking it', () => {
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  const runner = new ScopedFakeRunner();
  runner.inspect = () => ({ status: 0, stdout: 'not json', stderr: '' });
  runner.rmStatus = 1;

  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, staged),
  );

  const err = expectContainerError(caught, SCOPED_ID);
  expect(err.message).toContain('rollback');
  expect(existsSync(fx.activeDir)).toBe(true);
});

test('the mount signature describes scope and destinations, never secret values', () => {
  const fx = makeGeminiCorpusFixture();
  seedGeminiBundle(fx, '-first');
  const runnerA = new ScopedFakeRunner();
  runnerA.mounts = geminiLiveMounts(fx);
  const leaseA = reconcileScopedContainer(
    fx.loaded,
    runnerA,
    stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope()),
  );

  // Same scope and destinations with rotated secret bytes: the signature
  // must not change, proving no secret value is hashed into it.
  seedGeminiBundle(fx, '-second');
  const runnerB = new ScopedFakeRunner();
  runnerB.statusStdout = 'quorum-appliance: exists, running\n';
  runnerB.mounts = geminiLiveMounts(fx);
  const leaseB = reconcileScopedContainer(
    fx.loaded,
    runnerB,
    stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope()),
  );
  expect(leaseB.mountSignature).toBe(leaseA.mountSignature);

  // A different asserted scope produces a different signature.
  const runnerC = new ScopedFakeRunner();
  runnerC.statusStdout = 'quorum-appliance: exists, running\n';
  runnerC.mounts = envOnlyMounts(fx);
  const leaseC = reconcileScopedContainer(
    fx.loaded,
    runnerC,
    stageProbeCredentialMaterial(fx.loaded),
  );
  expect(leaseC.mountSignature).not.toBe(leaseA.mountSignature);
});

test('the mount signature covers the complete asserted scope, field by field', () => {
  const fx = makeScopedFixture({ corpus: [...SIGNATURE_CORPUS] });
  seedSharedAuthBundle(fx);

  const signatureFor = (
    scope: LiveCredentialScope,
    auth: readonly { name: string; path: string }[] = [],
  ): string => {
    const runner = new ScopedFakeRunner();
    runner.statusStdout = 'quorum-appliance: exists, running\n';
    runner.mounts = scopedInspectMounts({
      envFile: join(fx.activeDir, 'agent.env'),
      auth,
    });
    return reconcileScopedContainer(
      fx.loaded,
      runner,
      stageLiveCredentialMaterial(fx.loaded, scope),
    ).mountSignature;
  };

  // agentEnv projections differ (both pi api-key pairs, zero mounts).
  expect(signatureFor(signatureScope('pi', 'pi_key_openai_fx'))).not.toBe(
    signatureFor(signatureScope('pi', 'pi_key_openrouter_fx')),
  );

  // OAuth kind AND gemini mode differ while the mount name is identical
  // (gemini vs antigravity both mount 'gemini'). A mode-only delta is not
  // canonically constructible — the mode is derived from the credential —
  // so this pair covers the mode field alongside the kind field.
  expect(
    signatureFor(signatureScope('gemini', 'gemini_oauth_fx'), [
      { name: 'gemini', path: join(fx.activeDir, 'auth/gemini') },
    ]),
  ).not.toBe(
    signatureFor(signatureScope('antigravity', 'antigravity_default'), [
      { name: 'gemini', path: join(fx.activeDir, 'auth/gemini') },
    ]),
  );

  // OAuth provider differs (identical pi destinations).
  expect(
    signatureFor(signatureScope('pi', 'pi_oauth_openai_fx'), [
      { name: 'pi', path: join(fx.activeDir, 'auth/pi') },
    ]),
  ).not.toBe(
    signatureFor(signatureScope('pi', 'pi_oauth_anthropic_fx'), [
      { name: 'pi', path: join(fx.activeDir, 'auth/pi') },
    ]),
  );
});

test('captured-container mount topology is validated exactly and failures roll back only the captured id', () => {
  const cases: {
    readonly label: string;
    readonly fragment: string;
    readonly mounts: (fx: ScopedFixture) => FakeInspectMount[];
  }[] = [
    {
      label: 'missing credentials env mount',
      fragment: '/run/evals/credentials.env',
      mounts: (fx) =>
        geminiLiveMounts(fx).filter(
          (mount) => mount.Destination !== '/run/evals/credentials.env',
        ),
    },
    {
      label: 'credentials env mount is read-write',
      fragment: '/run/evals/credentials.env',
      mounts: (fx) =>
        geminiLiveMounts(fx).map((mount) =>
          mount.Destination === '/run/evals/credentials.env'
            ? { ...mount, RW: true }
            : mount,
        ),
    },
    {
      label: 'credentials env mount from the wrong source',
      fragment: '/run/evals/credentials.env',
      mounts: (fx) =>
        geminiLiveMounts(fx).map((mount) =>
          mount.Destination === '/run/evals/credentials.env'
            ? { ...mount, Source: join(fx.root, 'impostor.env') }
            : mount,
        ),
    },
    {
      label: 'missing asserted auth mount',
      fragment: '/auth/gemini',
      mounts: (fx) => envOnlyMounts(fx),
    },
    {
      label: 'auth mount is read-write',
      fragment: '/auth/gemini',
      mounts: (fx) =>
        geminiLiveMounts(fx).map((mount) =>
          mount.Destination === '/auth/gemini' ? { ...mount, RW: true } : mount,
        ),
    },
    {
      label: 'auth mount from the wrong source',
      fragment: '/auth/gemini',
      mounts: (fx) =>
        geminiLiveMounts(fx).map((mount) =>
          mount.Destination === '/auth/gemini'
            ? { ...mount, Source: join(fx.root, 'evil-auth') }
            : mount,
        ),
    },
    {
      label: 'unasserted extra auth mount',
      fragment: 'unasserted',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: join(fx.root, 'hostile-codex'),
              Destination: '/auth/codex',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'supervisor exec env file mounted into the container',
      fragment: 'supervisor',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: join(fx.activeDir, 'supervisor.exec.env'),
              Destination: '/evil/supervisor',
              RW: false,
            },
          ],
        }),
    },
  ];

  for (const { fragment, mounts } of cases) {
    const fx = makeGeminiCorpusFixture();
    seedGeminiBundle(fx);
    const staged = stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope());
    const runner = new ScopedFakeRunner();
    runner.mounts = mounts(fx);

    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    const err = expectContainerError(caught, fragment);
    expect(err.code).toBe('container_unhealthy');
    // Rollback targets exactly the captured id, never the configured name.
    expect(runner.calls[runner.calls.length - 1]).toEqual({
      command: 'docker',
      args: ['rm', '-f', SCOPED_ID],
    });
    const wrapper = evalsContainerPath(fx.loaded);
    expect(
      runner.calls.some(
        (call) =>
          call.command === wrapper &&
          call.args[call.args.length - 1] === 'down',
      ),
    ).toBe(false);
  }

  // An asserted-empty scope tolerates no auth mount at all.
  const fx = makeScopedFixture();
  const staged = stageProbeCredentialMaterial(fx.loaded);
  const runner = new ScopedFakeRunner();
  runner.mounts = scopedInspectMounts({
    envFile: join(fx.activeDir, 'agent.env'),
    extra: [
      {
        Type: 'bind',
        Source: join(fx.root, 'hostile-codex'),
        Destination: '/auth/codex',
        RW: false,
      },
    ],
  });
  const caught = captureError(() =>
    reconcileScopedContainer(fx.loaded, runner, staged),
  );
  expectContainerError(caught, 'unasserted');
  expect(runner.calls[runner.calls.length - 1]).toEqual({
    command: 'docker',
    args: ['rm', '-f', SCOPED_ID],
  });
});

// The captured topology is validated against the loaded appliance boundaries,
// not just against the asserted destinations: a container that carries the
// blessed bundle, an unasserted piece of the scoped credential state, or the
// worker-only supervisor env file can never be blessed as a lease, wherever
// it hung that material and whatever it called the destination.

test('captured topology refuses the blessed bundle at any destination, including /auth itself', () => {
  const cases: {
    readonly label: string;
    readonly fragment: string;
    readonly mounts: (fx: ScopedFixture) => FakeInspectMount[];
  }[] = [
    {
      // The exact reviewer probe: the whole blessed bundle read-only at
      // /auth, whose component the fixed destinations all live under.
      label: 'the whole bundle mounted at /auth',
      fragment: 'blessed credential bundle',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: fx.bundleDir,
              Destination: '/auth',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'the whole bundle mounted somewhere unrelated',
      fragment: 'blessed credential bundle',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: fx.bundleDir,
              Destination: '/mnt/blessed',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'one file from inside the bundle',
      fragment: 'blessed credential bundle',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: join(fx.bundleDir, 'credentials.env'),
              Destination: '/run/evals/other.env',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'a parent directory containing the bundle',
      fragment: 'blessed credential bundle',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: join(fx.root, 'credentials'),
              Destination: '/mnt/credentials',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'the active slot root, which contains the supervisor env file',
      fragment: 'supervisor exec env file',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: fx.activeDir,
              Destination: '/mnt/active',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'a grandparent directory containing the supervisor env file',
      fragment: 'supervisor exec env file',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: join(fx.root, 'state'),
              Destination: '/mnt/state',
              RW: false,
            },
          ],
        }),
    },
    {
      label: 'an unasserted mount at /auth itself',
      fragment: '/auth',
      mounts: (fx) =>
        scopedInspectMounts({
          envFile: join(fx.activeDir, 'agent.env'),
          auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
          extra: [
            {
              Type: 'bind',
              Source: join(fx.root, 'not-credentials'),
              Destination: '/auth',
              RW: false,
            },
          ],
        }),
    },
  ];

  for (const { label, fragment, mounts } of cases) {
    const fx = makeGeminiCorpusFixture();
    seedGeminiBundle(fx);
    const staged = stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope());
    const runner = new ScopedFakeRunner();
    runner.mounts = mounts(fx);

    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    const err = expectContainerError(caught, fragment);
    expect(`${label}: ${err.code}`).toBe(`${label}: container_unhealthy`);
    // Rollback targets exactly the captured id, never the configured name.
    expect(runner.calls[runner.calls.length - 1]).toEqual({
      command: 'docker',
      args: ['rm', '-f', SCOPED_ID],
    });
  }
});

test('captured topology refuses unasserted scoped credential state for an asserted-empty generation', () => {
  // An asserted-empty generation has no supervisor env file, so scoped state
  // is refused on its own boundary rather than as a supervisor leak.
  for (const slot of ['active', 'staging', 'recovery'] as const) {
    const fx = makeScopedFixture();
    const staged = stageProbeCredentialMaterial(fx.loaded);
    const runner = new ScopedFakeRunner();
    runner.mounts = scopedInspectMounts({
      envFile: join(fx.activeDir, 'agent.env'),
      extra: [
        {
          Type: 'bind',
          Source: join(fx.scopedRoot, slot),
          Destination: `/mnt/${slot}`,
          RW: false,
        },
      ],
    });

    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    const err = expectContainerError(caught, 'scoped credential state');
    expect(`${slot}: ${err.code}`).toBe(`${slot}: container_unhealthy`);
    expect(runner.calls[runner.calls.length - 1]).toEqual({
      command: 'docker',
      args: ['rm', '-f', SCOPED_ID],
    });
  }
});

test('captured topology accepts the exact asserted mounts beside ordinary code mounts', () => {
  const fx = makeGeminiCorpusFixture();
  seedGeminiBundle(fx);
  const staged = stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope());
  const runner = new ScopedFakeRunner();
  runner.mounts = scopedInspectMounts({
    envFile: join(fx.activeDir, 'agent.env'),
    auth: [{ name: 'gemini', path: join(fx.activeDir, 'auth/gemini') }],
    extra: [
      {
        Type: 'bind',
        Source: fx.loaded.config.evals.path,
        Destination: '/workspace/evals',
        RW: true,
      },
      {
        Type: 'bind',
        Source: fx.loaded.config.superpowers.path,
        Destination: '/workspace/superpowers',
        RW: false,
      },
      {
        Type: 'bind',
        Source: fx.loaded.config.container.results_root,
        Destination: '/workspace/evals/results',
        RW: true,
      },
    ],
  });

  const lease = reconcileScopedContainer(fx.loaded, runner, staged);

  expect(lease.id).toBe(SCOPED_ID);
  expect(lease.credentialScope).toEqual(geminiCorpusScope());
  expect(
    runner.calls.some(
      (call) => call.command === 'docker' && call.args[0] === 'rm',
    ),
  ).toBe(false);
});

test('material paths must be the exact fixed slot paths, not descendants', () => {
  const fx = makeScopedFixture();
  seedGeminiBundle(fx);

  // Direct active-material boundary.
  const live = liveActiveMaterial(fx);
  const activeAlternates = [
    { ...live, agentEnvFile: join(fx.activeDir, 'nested/agent.env') },
    {
      ...live,
      supervisorExecEnvFile: join(fx.activeDir, 'nested/supervisor.exec.env'),
    },
    {
      ...live,
      authMounts: [
        { name: 'gemini', path: join(fx.activeDir, 'auth/gemini/nested') },
      ],
    },
    {
      ...live,
      authMounts: [
        { name: 'gemini', path: join(fx.activeDir, 'auth/gemini-x') },
      ],
    },
  ];
  for (const active of activeAlternates) {
    const caught = captureError(() =>
      scopedUpContainerArgs(
        fx.loaded,
        active as Parameters<typeof scopedUpContainerArgs>[1],
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
  }

  // Staged boundary: alternate paths fail before any runner call and never
  // discard the stage.
  const staged = stageLiveCredentialMaterial(fx.loaded, GEMINI_OAUTH_SCOPE);
  const stagedAlternates = [
    { ...staged, agentEnvFile: join(fx.stagingDir, 'nested/agent.env') },
    {
      ...staged,
      supervisorExecEnvFile: join(fx.stagingDir, 'nested/supervisor.exec.env'),
    },
    {
      ...staged,
      authMounts: [
        { name: 'gemini', path: join(fx.stagingDir, 'auth/gemini/nested') },
      ],
    },
    {
      ...staged,
      authMounts: [
        { name: 'gemini', path: join(fx.stagingDir, 'auth/gemini-x') },
      ],
    },
  ];
  for (const tampered of stagedAlternates) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(
        fx.loaded,
        runner,
        tampered as unknown as StagedCredentialMaterial,
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect(runner.calls).toHaveLength(0);
    expect(existsSync(fx.stagingDir)).toBe(true);
  }
});

test('a same-mount cross-scope swap fails before down or activation', () => {
  // Staged for Antigravity, relabeled with the same-mount Gemini scope.
  const agy = makeScopedFixture();
  seedSharedAuthBundle(agy);
  const agyStaged = stageLiveCredentialMaterial(
    agy.loaded,
    ANTIGRAVITY_SAME_MOUNT_SCOPE,
  );
  const relabeledGemini = {
    ...agyStaged,
    credentialScope: GEMINI_OAUTH_SCOPE,
  };

  // Staged for Gemini, relabeled with the same-mount Antigravity scope.
  const gem = makeScopedFixture();
  seedSharedAuthBundle(gem);
  const gemStaged = stageLiveCredentialMaterial(gem.loaded, GEMINI_OAUTH_SCOPE);
  const relabeledAntigravity = {
    ...gemStaged,
    credentialScope: ANTIGRAVITY_SAME_MOUNT_SCOPE,
  };

  for (const [fx, staged] of [
    [agy, relabeledGemini],
    [gem, relabeledAntigravity],
  ] as const) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(
        fx.loaded,
        runner,
        staged as unknown as StagedCredentialMaterial,
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect((caught as ApplianceError).message).toContain('projected auth');
    expect(runner.calls).toHaveLength(0);
    expect(existsSync(fx.stagingDir)).toBe(true);
  }
});

test('a same-shape agent-env relabel of a live scope fails before any runner call', () => {
  // The staged generation was projected with destination X
  // (CLAUDE_CODE_OAUTH_TOKEN, the canonical claude oauth destination) and is
  // relabeled with a scope whose agentEnv names a DIFFERENT destination —
  // the same agent, credential, family, and file tree, so only the
  // canonical rederivation plus the agent.env variable-name binding can
  // catch it.
  const fx = makeScopedFixture({
    corpus: [
      {
        agent: 'claude',
        credential: CLAUDE_CORPUS_CREDENTIAL,
        credentialBody: CLAUDE_CORPUS_CREDENTIAL_BODY,
      },
    ],
  });
  seedSharedAuthBundle(fx);
  const staged = stageLiveCredentialMaterial(
    fx.loaded,
    claudeCorpusScope('CLAUDE_CODE_OAUTH_TOKEN'),
  );
  const relabeled = {
    ...staged,
    credentialScope: claudeCorpusScope('ANTHROPIC_API_KEY'),
  };

  const runner = new ScopedFakeRunner();
  const caught = captureError(() =>
    reconcileScopedContainer(
      fx.loaded,
      runner,
      relabeled as unknown as StagedCredentialMaterial,
    ),
  );

  expect(caught).toBeInstanceOf(ApplianceError);
  const err = caught as ApplianceError;
  expect(err.code).toBe('config_invalid');
  expect(err.message).toMatch(/scope|agent env/i);
  // Fails BEFORE any container/runner call, and the stage is untouched.
  expect(runner.calls).toHaveLength(0);
  expect(existsSync(fx.stagingDir)).toBe(true);
});

test('a tampered GEMINI_AUTH_TYPE mode value in agent.env fails typed before any runner call and leaves the stage byte-for-byte unchanged', () => {
  // The corpus pair (gemini × gemini_oauth_fx) canonically derives mode
  // 'oauth-personal'. The staged agent.env is rewritten to carry every other
  // mode-shaped value: the name/count binding still passes (exactly one
  // GEMINI_AUTH_TYPE line in the expected position), so only the exact
  // mode-value check can catch the tamper.
  const tamperedModes: readonly string[] = [
    "GEMINI_AUTH_TYPE='gemini-api-key'\n", // the other canonical mode
    'GEMINI_AUTH_TYPE=gemini-api-key\n', // bare tampered token
    "GEMINI_AUTH_TYPE='oauth-personal '\n", // near-miss trailing space
    "GEMINI_AUTH_TYPE=''\n", // empty
    "GEMINI_AUTH_TYPE='OAuth-Personal'\n", // case-mangled
  ];
  for (const tamperedMode of tamperedModes) {
    const fx = makeGeminiCorpusFixture();
    seedGeminiBundle(fx);
    const staged = stageLiveCredentialMaterial(fx.loaded, geminiCorpusScope());
    writeFileSync(join(fx.stagingDir, 'agent.env'), tamperedMode);
    const stageBefore = fingerprintTree(fx.stagingDir);

    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    expect(caught).toBeInstanceOf(ApplianceError);
    const err = caught as ApplianceError;
    expect(err.code).toBe('config_invalid');
    expect(err.message).toContain('GEMINI_AUTH_TYPE');
    // The refusal must never echo the value: a tampered entry may carry
    // secret-shaped material, so only the variable NAME may appear.
    expect(err.message).not.toContain('gemini-api-key');
    expect(err.message).not.toContain('OAuth-Personal');
    expect(err.message).not.toContain('oauth-personal ');
    // Fails BEFORE any wrapper or docker call, and the staged material is
    // byte-for-byte unchanged (paths, kinds, modes, bytes).
    expect(runner.calls).toHaveLength(0);
    expect(fingerprintTree(fx.stagingDir)).toBe(stageBefore);
  }
});

test('a duplicate GEMINI_AUTH_TYPE destination stages both assignments and reconciles canonically', () => {
  // gemini_key_authtype_fx projects its api key INTO GEMINI_AUTH_TYPE, so
  // the canonical stage carries two assignments to that name — the binding
  // must accept the untampered duplicate and activation must preserve both
  // lines byte-for-byte.
  const fx = makeGeminiKeyAuthtypeFixture();
  seedGeminiKeyAuthtypeBundle(fx);
  const staged = stageLiveCredentialMaterial(
    fx.loaded,
    geminiKeyAuthtypeScope(),
  );
  expect(readFileSync(join(fx.stagingDir, 'agent.env'), 'utf8')).toBe(
    GEMINI_KEY_AUTHTYPE_CANONICAL_ENV,
  );
  const runner = new ScopedFakeRunner();
  runner.mounts = envOnlyMounts(fx);

  const lease = reconcileScopedContainer(fx.loaded, runner, staged);

  expect(lease.id).toBe(SCOPED_ID);
  expect(lease.credentialScope).toEqual(geminiKeyAuthtypeScope());
  expect(existsSync(fx.stagingDir)).toBe(false);
  expect(readFileSync(join(fx.activeDir, 'agent.env'), 'utf8')).toBe(
    GEMINI_KEY_AUTHTYPE_CANONICAL_ENV,
  );
});

test('tampering only the final duplicate GEMINI_AUTH_TYPE mode assignment fails typed before any runner call and leaves the stage byte-for-byte unchanged', () => {
  // Same canonical duplicate-destination stage as above; the FIRST
  // GEMINI_AUTH_TYPE line (the projected credential value) stays canonical
  // and only the FINAL line — the derived mode the shell makes
  // runtime-authoritative — is tampered. Both duplicate assignments remain,
  // so the name/count/order binding still passes and a first-match lookup
  // would validate the untampered first line; only validating the mode at
  // its exact final expected position catches the tamper.
  const canonicalFirstLine = "GEMINI_AUTH_TYPE='gemini-api-key'\n";
  const tamperedFinalLines: readonly string[] = [
    "GEMINI_AUTH_TYPE='oauth-personal'\n", // the other canonical mode
    'GEMINI_AUTH_TYPE=oauth-personal\n', // bare tampered token
    "GEMINI_AUTH_TYPE=''\n", // emptied mode
  ];
  for (const tamperedFinalLine of tamperedFinalLines) {
    const fx = makeGeminiKeyAuthtypeFixture();
    seedGeminiKeyAuthtypeBundle(fx);
    const staged = stageLiveCredentialMaterial(
      fx.loaded,
      geminiKeyAuthtypeScope(),
    );
    expect(readFileSync(join(fx.stagingDir, 'agent.env'), 'utf8')).toBe(
      GEMINI_KEY_AUTHTYPE_CANONICAL_ENV,
    );
    writeFileSync(
      join(fx.stagingDir, 'agent.env'),
      `${canonicalFirstLine}${tamperedFinalLine}`,
    );
    const stageBefore = fingerprintTree(fx.stagingDir);

    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );

    expect(caught).toBeInstanceOf(ApplianceError);
    const err = caught as ApplianceError;
    expect(err.code).toBe('config_invalid');
    expect(err.message).toContain('GEMINI_AUTH_TYPE');
    // No observed value in the refusal: neither the tampered mode nor the
    // canonical one may be echoed.
    expect(err.message).not.toContain('oauth-personal');
    expect(err.message).not.toContain('gemini-api-key');
    expect(runner.calls).toHaveLength(0);
    expect(fingerprintTree(fx.stagingDir)).toBe(stageBefore);
  }
});

test('a pi provider relabel at the same projected path fails before any runner call', () => {
  // The staged auth/pi/agent/auth.json carries exactly the canonical
  // provider's own-property key (openai-codex); the scope object is
  // relabeled to a DIFFERENT provider (anthropic) with the identical mount
  // name, file tree, and slot paths — only the provider binding can catch
  // it. The corpus pair (pi × pi_default) canonically rederives provider
  // openai-codex, so the relabel fails the exact scope comparison too.
  const fx = makeScopedFixture({
    corpus: [
      {
        agent: 'pi',
        credential: PI_CORPUS_CREDENTIAL,
        credentialBody: PI_CORPUS_CREDENTIAL_BODY,
      },
    ],
  });
  seedSharedAuthBundle(fx);
  const staged = stageLiveCredentialMaterial(
    fx.loaded,
    piCorpusScope('openai-codex'),
  );
  const relabeled = {
    ...staged,
    credentialScope: piCorpusScope('anthropic'),
  };

  const runner = new ScopedFakeRunner();
  const caught = captureError(() =>
    reconcileScopedContainer(
      fx.loaded,
      runner,
      relabeled as unknown as StagedCredentialMaterial,
    ),
  );

  expect(caught).toBeInstanceOf(ApplianceError);
  const err = caught as ApplianceError;
  expect(err.code).toBe('config_invalid');
  expect(err.message).toMatch(/scope|provider/i);
  expect(runner.calls).toHaveLength(0);
  expect(existsSync(fx.stagingDir)).toBe(true);
});

test('the staged auth tree must contain exactly the scope-required files', () => {
  // Extra rogue file inside the projected tree.
  const extra = makeScopedFixture();
  seedGeminiBundle(extra);
  const extraStaged = stageLiveCredentialMaterial(
    extra.loaded,
    GEMINI_OAUTH_SCOPE,
  );
  writeFileSync(join(extra.stagingDir, 'auth/gemini/rogue.json'), '{}');

  // Missing one of the required files.
  const missing = makeScopedFixture();
  seedGeminiBundle(missing);
  const missingStaged = stageLiveCredentialMaterial(
    missing.loaded,
    GEMINI_OAUTH_SCOPE,
  );
  rmSync(join(missing.stagingDir, 'auth/gemini/oauth_creds.json'));

  // An asserted-empty stage carrying an auth tree.
  const strayAuth = makeScopedFixture();
  const strayAuthStaged = stageProbeCredentialMaterial(strayAuth.loaded);
  mkdirSync(join(strayAuth.stagingDir, 'auth/codex'), { recursive: true });
  writeFileSync(join(strayAuth.stagingDir, 'auth/codex/auth.json'), '{}');

  // A live scope with no oauth projection carrying an auth tree.
  const noOauth = makeScopedFixture();
  seedGeminiBundle(noOauth);
  const noOauthStaged = stageLiveCredentialMaterial(
    noOauth.loaded,
    agentEnvKeyScope('ANTHROPIC_API_KEY'),
  );
  mkdirSync(join(noOauth.stagingDir, 'auth/gemini'), { recursive: true });
  writeFileSync(join(noOauth.stagingDir, 'auth/gemini/oauth_creds.json'), '{}');

  for (const [fx, staged] of [
    [extra, extraStaged],
    [missing, missingStaged],
    [strayAuth, strayAuthStaged],
    [noOauth, noOauthStaged],
  ] as const) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(fx.loaded, runner, staged),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect((caught as ApplianceError).message).toContain('projected auth');
    expect(runner.calls).toHaveLength(0);
  }
});

// The real corpus kimi OAuth pair (kimi × kimi_default): mountOnly kimi
// with the optional oauth/kimi-code file, so the optional-file behavior can
// be exercised canonically.
const KIMI_CORPUS_CREDENTIAL = 'kimi_default';
const KIMI_CORPUS_CREDENTIAL_BODY = `    model: kimi-for-coding\n    auth: oauth\n    harnesses: [kimi]\n`;
function kimiCorpusScope(): LiveCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'live',
    agent: 'kimi',
    runtimeFamily: 'kimi',
    credential: KIMI_CORPUS_CREDENTIAL,
    agentEnv: [],
    geminiAuthType: null,
    oauth: { kind: 'kimi', mountName: 'kimi' },
  };
}

function makeKimiCorpusFixture(): ScopedFixture {
  return makeScopedFixture({
    corpus: [
      {
        agent: 'kimi',
        credential: KIMI_CORPUS_CREDENTIAL,
        credentialBody: KIMI_CORPUS_CREDENTIAL_BODY,
      },
    ],
  });
}

test('the optional kimi oauth file is accepted present or absent', () => {
  const withOptional = makeKimiCorpusFixture();
  seedSharedAuthBundle(withOptional);
  const runnerA = new ScopedFakeRunner();
  runnerA.mounts = scopedInspectMounts({
    envFile: join(withOptional.activeDir, 'agent.env'),
    auth: [{ name: 'kimi', path: join(withOptional.activeDir, 'auth/kimi') }],
  });
  const leaseA = reconcileScopedContainer(
    withOptional.loaded,
    runnerA,
    stageLiveCredentialMaterial(withOptional.loaded, kimiCorpusScope()),
  );
  expect(leaseA.credentialScope).toEqual(kimiCorpusScope());

  const withoutOptional = makeKimiCorpusFixture();
  seedSharedAuthBundle(withoutOptional);
  rmSync(join(withoutOptional.bundleDir, 'kimi-code/oauth/kimi-code'), {
    force: true,
  });
  const runnerB = new ScopedFakeRunner();
  runnerB.mounts = scopedInspectMounts({
    envFile: join(withoutOptional.activeDir, 'agent.env'),
    auth: [
      { name: 'kimi', path: join(withoutOptional.activeDir, 'auth/kimi') },
    ],
  });
  const leaseB = reconcileScopedContainer(
    withoutOptional.loaded,
    runnerB,
    stageLiveCredentialMaterial(withoutOptional.loaded, kimiCorpusScope()),
  );
  expect(leaseB.credentialScope).toEqual(kimiCorpusScope());
});

test('an incomplete or malformed scope is refused before any runner call', () => {
  const fx = makeScopedFixture();
  seedGeminiBundle(fx);
  const staged = stageLiveCredentialMaterial(fx.loaded, GEMINI_OAUTH_SCOPE);
  const broken = [
    { ...staged, credentialScope: { ...GEMINI_OAUTH_SCOPE, schemaVersion: 2 } },
    {
      ...staged,
      credentialScope: { ...GEMINI_OAUTH_SCOPE, agent: '' },
    },
    {
      ...staged,
      credentialScope: { ...GEMINI_OAUTH_SCOPE, credential: '' },
    },
    {
      ...staged,
      credentialScope: { ...GEMINI_OAUTH_SCOPE, runtimeFamily: '' },
    },
    {
      ...staged,
      credentialScope: {
        ...GEMINI_OAUTH_SCOPE,
        agentEnv: [{ destinationName: '', sourceNames: ['X'] }],
      } as unknown as LiveCredentialScope,
    },
    {
      ...staged,
      credentialScope: {
        ...GEMINI_OAUTH_SCOPE,
        geminiAuthType: 'hostile-mode',
      } as unknown as LiveCredentialScope,
    },
    {
      ...staged,
      credentialScope: {
        ...GEMINI_OAUTH_SCOPE,
        oauth: { kind: 'gemini', mountName: 'pi' },
      } as unknown as LiveCredentialScope,
    },
    {
      ...staged,
      credentialScope: {
        ...GEMINI_OAUTH_SCOPE,
        oauth: { kind: 'pi', mountName: 'pi' },
      } as unknown as LiveCredentialScope,
    },
    {
      ...staged,
      credentialScope: {
        ...EMPTY_CREDENTIAL_SCOPE,
        agent: 'not-null',
      } as unknown as typeof EMPTY_CREDENTIAL_SCOPE,
    },
  ];
  for (const tampered of broken) {
    const runner = new ScopedFakeRunner();
    const caught = captureError(() =>
      reconcileScopedContainer(
        fx.loaded,
        runner,
        tampered as unknown as StagedCredentialMaterial,
      ),
    );
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect(runner.calls).toHaveLength(0);
    expect(existsSync(fx.stagingDir)).toBe(true);
  }
});

// --- runInLeasedContainer ----------------------------------------------------

test('runInLeasedContainer execs through the wrapper against the immutable lease id', () => {
  const fx = makeScopedFixture();
  const runner = new ScopedFakeRunner();
  runner.execResult = { status: 0, stdout: 'ok\n', stderr: '' };
  const lease = scopedLease(fx);

  const result = runInLeasedContainer(
    fx.loaded,
    runner,
    lease,
    ['quorum', 'list'],
    'container_unhealthy',
    'lease exec failed',
  );

  expect(result.stdout).toBe('ok\n');
  expect(runner.calls).toEqual([
    {
      command: evalsContainerPath(fx.loaded),
      args: scopedExecContainerArgs(fx.loaded, lease, ['quorum', 'list']),
    },
  ]);
});

test('runInLeasedContainer surfaces failures with the given typed code and refuses a mismatched lease', () => {
  const fx = makeScopedFixture();
  const runner = new ScopedFakeRunner();
  runner.execResult = { status: 1, stdout: '', stderr: 'boom\n' };

  const failed = captureError(() =>
    runInLeasedContainer(
      fx.loaded,
      runner,
      scopedLease(fx),
      ['quorum', 'list'],
      'quorum_check_failed',
      'lease exec failed',
    ),
  );
  expect(failed).toBeInstanceOf(ApplianceError);
  expect((failed as ApplianceError).code).toBe('quorum_check_failed');
  expect((failed as ApplianceError).message).toContain('lease exec failed');

  const mismatched = captureError(() =>
    runInLeasedContainer(
      fx.loaded,
      new ScopedFakeRunner(),
      scopedLease(fx, { name: 'other-container' }),
      ['quorum', 'list'],
      'container_unhealthy',
      'lease exec failed',
    ),
  );
  expect(mismatched).toBeInstanceOf(ApplianceError);
  expect((mismatched as ApplianceError).code).toBe('config_invalid');
});

// --- docker exec --env-file capability ---------------------------------------

class HelpRunner implements CommandRunner {
  calls: { command: string; args: readonly string[] }[] = [];
  result: CommandResult;

  constructor(result: CommandResult) {
    this.result = result;
  }

  run(command: string, args: readonly string[]): CommandResult {
    this.calls.push({ command, args });
    return this.result;
  }
}

test('requireDockerExecEnvFile probes docker exec --help and accepts --env-file support', () => {
  const runner = new HelpRunner({
    status: 0,
    stdout: 'Usage: docker exec\n  --env-file list\n',
    stderr: '',
  });
  requireDockerExecEnvFile(runner);
  expect(runner.calls).toEqual([
    { command: 'docker', args: ['exec', '--help'] },
  ]);
  expect(dockerExecEnvFileSupport(runner)).toBe(true);
});

test('requireDockerExecEnvFile fails typed when --env-file is unsupported or the probe fails', () => {
  const unsupported = new HelpRunner({
    status: 0,
    stdout: 'Usage: docker exec\n  --env list\n',
    stderr: '',
  });
  const missing = new HelpRunner({
    status: 1,
    stdout: '',
    stderr: 'docker: command not found\n',
  });
  for (const runner of [unsupported, missing]) {
    const caught = captureError(() => requireDockerExecEnvFile(runner));
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).message).toContain('--env-file');
    expect(dockerExecEnvFileSupport(runner)).toBe(false);
  }
});

// --- lease <-> durable job evidence (F13 Task 5) -----------------------------
// The in-memory lease is the runnable authority; the job carries only durable
// evidence. The conversion is exact in both directions, and a record that
// cannot prove BOTH halves (a non-null container id and a non-null top-level
// live scope) can never be turned back into something runnable.

const LEASE_ID =
  'dec0de0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

function sampleLease(overrides: Partial<ContainerLease> = {}): ContainerLease {
  return {
    name: 'quorum-appliance',
    id: LEASE_ID,
    imageId: 'sha256:img-9',
    mountSignature: 'f'.repeat(64),
    credentialScope: GEMINI_OAUTH_SCOPE,
    ...overrides,
  };
}

function jobWithEvidence(
  container: JobRecord['container'],
  scope: JobRecord['credential_scope'],
): JobRecord {
  return {
    schema_version: 1,
    job_id: 'job-lease-1',
    kind: 'run',
    status: 'running',
    created_at: '2026-08-18T00:00:00.000Z',
    updated_at: '2026-08-18T00:00:00.000Z',
    started_at: null,
    finished_at: null,
    requester: {
      agent: null,
      thread: null,
      task: null,
      host_user: 'fixture',
      remote_identity: 'local:fixture',
    },
    command: { argv: ['quorum', 'run'], sanitized: true },
    request: { superpowers_ref: 'main' },
    credential_selection: { agent: 'gemini', credential: 'gemini_cred' },
    credential_scope: scope,
    credential_scope_source_evals_sha: 'e'.repeat(40),
    campaign: null,
    refs: null,
    credential_bundle: null,
    container,
    process: null,
    artifacts: {
      run_id: null,
      batch_id: null,
      stdout_log: '/dev/null',
      stderr_log: '/dev/null',
      provenance: '/dev/null',
    },
    progress: null,
    result: { exit_code: null, summary: null },
    error: null,
  };
}

test('leaseToJobContainerEvidence drops the in-memory scope and keeps the durable field names', () => {
  const evidence = leaseToJobContainerEvidence(sampleLease());

  expect(Object.keys(evidence).sort()).toEqual([
    'id',
    'image_id',
    'mount_signature',
    'name',
  ]);
  expect(evidence).toEqual({
    name: 'quorum-appliance',
    id: LEASE_ID,
    image_id: 'sha256:img-9',
    mount_signature: 'f'.repeat(64),
  });
  const serialized = JSON.stringify(evidence);
  expect(serialized).not.toContain('credentialScope');
  expect(serialized).not.toContain('gemini_cred');
});

test('liveLeaseFromJob rebuilds exactly the lease its evidence came from', () => {
  const lease = sampleLease();
  const job = jobWithEvidence(
    leaseToJobContainerEvidence(lease),
    lease.credentialScope,
  );

  expect(liveLeaseFromJob(job)).toEqual(lease);
});

test('liveLeaseFromJob refuses tampered, null-id, and null-scope records', () => {
  const lease = sampleLease();
  const evidence = leaseToJobContainerEvidence(lease);
  const cases: readonly {
    readonly what: string;
    readonly job: JobRecord;
  }[] = [
    {
      what: 'null scope (a record predating scoped delivery)',
      job: jobWithEvidence(evidence, null),
    },
    {
      what: 'asserted-empty scope',
      job: jobWithEvidence(evidence, EMPTY_CREDENTIAL_SCOPE),
    },
    {
      what: 'no container evidence',
      job: jobWithEvidence(null, lease.credentialScope),
    },
    {
      what: 'null container id',
      job: jobWithEvidence({ ...evidence, id: null }, lease.credentialScope),
    },
    {
      what: 'blank container id',
      job: jobWithEvidence({ ...evidence, id: '   ' }, lease.credentialScope),
    },
    {
      what: 'ambiguous whitespace-bearing container id',
      job: jobWithEvidence(
        { ...evidence, id: `${LEASE_ID} other` },
        lease.credentialScope,
      ),
    },
    {
      what: 'blank container name',
      job: jobWithEvidence({ ...evidence, name: '' }, lease.credentialScope),
    },
    {
      what: 'blank mount signature',
      job: jobWithEvidence(
        { ...evidence, mount_signature: '' },
        lease.credentialScope,
      ),
    },
  ];

  for (const entry of cases) {
    const caught = captureError(() => liveLeaseFromJob(entry.job));
    expect(caught).toBeInstanceOf(ApplianceError);
    expect((caught as ApplianceError).code).toBe('config_invalid');
    expect((caught as ApplianceError).step).toBe('container');
  }
});

// --- repository-wide scoped call-site assertion (F13 Task 5) -----------------
// After the cutover there is exactly ONE way for appliance production code to
// reach a container process: through a ContainerLease. The full-bundle helpers
// are gone from the module, no source file mentions them, and no module other
// than container.ts can even name the wrapper's `exec` subcommand.

const DELETED_FULL_BUNDLE_HELPERS: readonly string[] = [
  'baseContainerArgs',
  'upContainerArgs',
  'execContainerArgs',
  'reconcileContainer',
  'runInContainer',
  'containerMountSignature',
  'discoveredAuthDirs',
  'assertScopedCredentialCutover',
];

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(path));
    } else if (entry.name.endsWith('.ts')) {
      files.push(path);
    }
  }
  return files;
}

test('the full-bundle container path is gone from the module surface', () => {
  const exported = Object.keys(containerModule);
  for (const name of DELETED_FULL_BUNDLE_HELPERS) {
    expect(exported).not.toContain(name);
  }
  expect(exported).toContain('reconcileScopedContainer');
  expect(exported).toContain('runInLeasedContainer');
  expect(exported).toContain('scopedExecContainerArgs');
});

// The named bindings a module imports from container.ts, which is the real
// call-site surface: everything container.ts exports is reachable only by
// naming it here (a namespace import would sidestep that, so it is refused
// outright below).
function containerImportNames(text: string): string[] {
  const named = text.match(
    /import\s*\{([\s\S]*?)\}\s*from\s*'\.\/container\.ts'/,
  );
  if (named?.[1] === undefined) {
    return [];
  }
  return named[1]
    .split(',')
    .map((part) => part.replace(/^\s*type\s+/, '').trim())
    .filter((part) => part !== '');
}

test('no source file can construct an arbitrary or Quorum exec without a lease', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(join(REPO, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const name of DELETED_FULL_BUNDLE_HELPERS) {
      if (new RegExp(`\\b${name}\\b`).test(text)) {
        offenders.push(`${file}: ${name}`);
      }
    }
  }
  expect(offenders).toEqual([]);

  // The wrapper's `exec` subcommand is nameable in exactly one module: the
  // scoped exec builder and the closed recorded-lifecycle primitive both live
  // in container.ts, so every other appliance module must go through them.
  // Matched in any quoting form, so switching quote style cannot smuggle a
  // second construction site past this guard.
  const execLiteral = /(['"`])exec\1/;
  const execNamers = sourceFiles(join(REPO, 'src/appliance'))
    .filter((file) => execLiteral.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(join(REPO, 'src/appliance/').length));
  expect(execNamers).toEqual(['container.ts']);

  // The import surface is what actually bounds the call sites: assert exactly
  // which modules can name the arbitrary-command exec builder, the fixed
  // probe/interrupt seam, and the wrapper path itself.
  const importsByModule = new Map<string, string[]>();
  for (const file of sourceFiles(join(REPO, 'src/appliance'))) {
    const module = basename(file);
    if (module === 'container.ts') {
      continue;
    }
    const text = readFileSync(file, 'utf8');
    // A namespace import would make the named-binding scan meaningless.
    expect(text).not.toMatch(
      /import\s+\*\s+as\s+\w+\s+from\s+'\.\/container\.ts'/,
    );
    importsByModule.set(module, containerImportNames(text));
  }
  const importersOf = (symbol: string): string[] =>
    [...importsByModule.entries()]
      .filter(([, names]) => names.includes(symbol))
      .map(([module]) => module)
      .sort();

  // Both live-run and retained-grading workers recover an immutable lease
  // before constructing their command. The builder remains the only scoped
  // exec construction seam; each caller must pass its recovered lease.
  expect(importersOf('scopedExecContainerArgs')).toEqual([
    'grading.ts',
    'process.ts',
  ]);
  expect(importersOf('runInLeasedContainer')).toEqual(['preflight.ts']);
  expect(importersOf('runRecordedContainerLifecycle')).toEqual(['process.ts']);
  expect(importersOf('reconcileScopedContainer')).toEqual(['preflight.ts']);
  // The wrapper path is only ever the command of a scoped exec (process.ts) or
  // of a name-only status probe (doctor.ts).
  expect(importersOf('evalsContainerPath')).toEqual([
    'doctor.ts',
    'process.ts',
  ]);

  // The temporary cutover module is deleted, not merely unimported.
  expect(existsSync(join(REPO, 'src/appliance/scoped-cutover.ts'))).toBe(false);
});
