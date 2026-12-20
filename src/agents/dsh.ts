import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify } from 'yaml';
import type { AgentConfig } from '../contracts/agent-config.ts';
import type { Credential } from '../contracts/credential.ts';
import {
  type ApiKeyResolution,
  resolveApiKey,
} from '../credentials/resolve.ts';
import { envSnapshot, getEnv } from '../env.ts';
import {
  CommandClientTimeoutError,
  type CommandResult,
  type CommandRunner,
} from './command-runner.ts';
import { type CodingAgent, ProvisionError, type RunHome } from './index.ts';
import { writePrivateFileNoFollow } from './private-file.ts';
import { provisionSubprocessEnv } from './subprocess-env.ts';

/** The env name DSH's provider patch reads its key from. DSH has no conventional
 *  api-key env of its own, so a credential without `api_key_env` fails closed. */
const DSH_API_KEY_ENV = 'DSH_API_KEY';

/** The preflight prompt: a one-token answer that proves the credential, the
 *  provider patch and the model route all work before any gauntlet spend. */
const PREFLIGHT_PROMPT = 'Reply with EXACTLY OK.';

/** A preflight that hangs is an environment problem, not a slow model. */
const PREFLIGHT_TIMEOUT_MS = 120_000;

const SESSION_FILE = 'session.v4.jsonl.zstd';

/** Expand a leading `~` to the operator's home dir. */
function expanduser(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/** The operator's DSH_BINARY override, or undefined when unset/blank. DSH ships
 *  as a desktop app whose CLI lives inside the bundle, so a host-side run names
 *  the binary here instead of putting a host path in the committed YAML. */
function explicitDshBinary(): string | undefined {
  const value = getEnv('DSH_BINARY');
  if (value === undefined || value.trim() === '') return undefined;
  return value;
}

function resolveExplicitDshBinary(binary: string): string {
  const pathLike =
    binary.startsWith('~') || binary.includes('/') || binary.includes('\\');
  if (!pathLike) {
    const resolved = Bun.which(binary, { PATH: envSnapshot()['PATH'] ?? '' });
    if (resolved === null || resolved === '') {
      throw new ProvisionError(
        `DSH_BINARY '${binary}' not found on PATH; cannot run DSH evals`,
      );
    }
    return resolved;
  }
  const resolved = resolve(expanduser(binary));
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new ProvisionError(
      `DSH_BINARY does not name an executable file: ${resolved}`,
    );
  }
  return resolved;
}

/** Resolve the DSH CLI to an absolute path: the DSH_BINARY override first
 *  (command name or path), else the YAML's `binary` on PATH. The resolved
 *  ABSOLUTE path is what the launcher execs, so launch-time PATH is irrelevant. */
export function resolveDshBinary(binary: string): string {
  const explicit = explicitDshBinary();
  if (explicit !== undefined) return resolveExplicitDshBinary(explicit);
  const resolved = Bun.which(binary, { PATH: envSnapshot()['PATH'] ?? '' });
  if (resolved === null || resolved === '') {
    throw new ProvisionError(
      `'${binary}' not found on PATH; set DSH_BINARY to the DSH CLI ` +
        "(e.g. the desktop bundle's Contents/Resources/runtime/cli/bin/dsh)",
    );
  }
  return resolved;
}

/** Build the per-run provider patch that points DSH's headless profile at the
 *  selected credential. DSH reads its own provider registry, so the model,
 *  endpoint and key all ride the patch; no host profile or model default is
 *  consulted. */
function buildProviderPatch(
  credential: Credential,
  reasoningEffort: string,
): unknown[] {
  const compat: Record<string, unknown> = {};
  if (credential.compat.thinking_format !== undefined) {
    compat['thinkingFormat'] = credential.compat.thinking_format;
  }
  if (credential.compat.max_tokens_field !== undefined) {
    compat['maxTokensField'] = credential.compat.max_tokens_field;
  }
  return [
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          'quorum-credential': {
            displayName: credential.model,
            apiKeyEnv: DSH_API_KEY_ENV,
            api: 'openai-completions',
            baseURL: credential.base_url,
            models: [
              {
                id: credential.model,
                name: credential.model,
                contextWindow: 1_000_000,
                maxTokens: 32_768,
                input: ['text', 'image'],
                reasoningEfforts: { high: 'high', max: 'max' },
                ...(Object.keys(compat).length > 0 ? { compat } : {}),
              },
            ],
            retryPolicy: {
              mode: 'always',
              backoff: {
                initialDelayMs: 15_000,
                maxDelayMs: 60_000,
                jitterRatio: 0.1,
              },
            },
            timeoutMs: 600_000,
            reasoning: 'high',
          },
        },
      },
    },
    {
      id: 'agent-default-model',
      name: '@deepseek-ai/dsh-agent-default-model',
      config: {
        provider: 'quorum-credential',
        model: credential.model,
        reasoningEffort,
      },
    },
  ];
}

/** The headless event stream's terminal event, or undefined when the run never
 *  reached one. A `final` row whose reason is `completed` is the only shape that
 *  proves the model answered; a stream that merely exits 0 does not. */
function completedFinalEvent(stdout: string): boolean {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row !== 'object' || row === null) continue;
    const record = row as { type?: unknown; reason?: { kind?: unknown } };
    if (record.type !== 'final') continue;
    return record.reason?.kind === 'completed';
  }
  return false;
}

/** True when the preflight's throwaway home holds at least one real session
 *  file — the isolation leg: DSH wrote its session where we pinned DSH_HOME,
 *  not into the operator's `~/.dsh`. */
function sessionLandedInHome(dshHome: string): boolean {
  const root = join(dshHome, 'sessions');
  let groups: string[];
  try {
    groups = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return false;
  }
  for (const group of groups) {
    let ids: string[];
    try {
      ids = readdirSync(join(root, group), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const id of ids) {
      if (existsSync(join(root, group, id, SESSION_FILE))) return true;
    }
  }
  return false;
}

/** Prove the credential, the provider patch and the model route work BEFORE the
 *  gauntlet spends anything. Runs one headless turn in its OWN throwaway home —
 *  never the run's home, so the preflight session can never reach the capture
 *  diff — and fails closed at setup when the model does not answer. */
function runDshAuthPreflight(
  runner: CommandRunner,
  binary: string,
  patch: string,
  apiKey: string,
): void {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'quorum-dsh-preflight-'));
  try {
    const dshHome = join(tmpRoot, 'dsh-home');
    const cwd = join(tmpRoot, 'cwd');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    const patchPath = join(dshHome, 'dsh-provider.patch.yml');
    writeFileSync(patchPath, patch, { mode: 0o600 });

    let result: CommandResult;
    try {
      result = runner.run(
        binary,
        [
          'headless',
          '--patch',
          patchPath,
          '--json',
          '--approval-policy',
          'never',
          PREFLIGHT_PROMPT,
        ],
        {
          cwd,
          env: provisionSubprocessEnv({
            DSH_HOME: dshHome,
            [DSH_API_KEY_ENV]: apiKey,
          }),
          timeoutMs: PREFLIGHT_TIMEOUT_MS,
        },
      );
    } catch (error) {
      // A timeout must read as a setup failure, not an `unknown`-stage error:
      // the runner maps ProvisionError to stage 'setup', everything else to
      // 'unknown'. DSH does not fail fast on a bad key — it retries until the
      // deadline — so this is the shape a wrong credential actually takes.
      if (error instanceof CommandClientTimeoutError) {
        throw new ProvisionError(
          `dsh auth preflight timed out after ${PREFLIGHT_TIMEOUT_MS}ms; ` +
            'the credential or provider route did not answer',
        );
      }
      throw error;
    }
    if (result.status !== 0) {
      throw new ProvisionError(
        `dsh auth preflight failed (exit ${result.status}); stderr: ${result.stderr
          .trim()
          .slice(0, 300)}`,
      );
    }
    if (!completedFinalEvent(result.stdout)) {
      throw new ProvisionError(
        `dsh auth preflight did not reach a completed final event; stdout: ${result.stdout
          .trim()
          .slice(0, 300)}`,
      );
    }
    if (!sessionLandedInHome(dshHome)) {
      throw new ProvisionError(
        `dsh auth preflight wrote no session under its isolated ${dshHome}; ` +
          'DSH did not honor the pinned DSH_HOME',
      );
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/** DSH provisioning: resolve the CLI, prove the credential authenticates, then
 *  seed the per-run credential env file and the provider patch the headless
 *  profile reads. The throwaway home keeps the host's `~/.dsh` profile,
 *  installed plugins, model defaults and prior sessions out of the run. */
export class DshAgent implements CodingAgent {
  readonly config: AgentConfig;
  constructor(config: AgentConfig) {
    this.config = config;
  }

  provision(
    home: RunHome,
    runner: CommandRunner,
    credential: Credential | undefined,
  ): Record<string, string> {
    if (home.superpowers?.mode === 'root') {
      throw new ProvisionError(
        'dsh: superpowers root staging is not implemented; use superpowers: none',
      );
    }
    if (credential === undefined) {
      throw new ProvisionError('dsh requires a credential');
    }
    if (credential.auth !== 'api-key') {
      throw new ProvisionError(
        `dsh: auth '${credential.auth}' is not supported; use 'api-key'`,
      );
    }
    if (credential.api !== 'openai-chat') {
      throw new ProvisionError(
        `dsh: api '${credential.api}' is not supported; use 'openai-chat'`,
      );
    }
    if (credential.base_url === undefined || credential.base_url === '') {
      throw new ProvisionError(
        'dsh: api-key credential requires base_url for the custom endpoint',
      );
    }
    const binary = resolveDshBinary(this.config.binary);

    // DSH has no conventional key env, so an api-key credential must name one.
    // resolveApiKey throws when neither exists; that error surfaces as a
    // ProvisionError so the run fails closed before any launch.
    let resolution: ApiKeyResolution;
    try {
      resolution = resolveApiKey(credential, undefined);
    } catch (error) {
      throw new ProvisionError(
        error instanceof Error ? error.message : String(error),
      );
    }
    if (resolution.kind !== 'env') {
      throw new ProvisionError(
        'dsh: could not resolve api key from credential',
      );
    }

    const reasoningEffort = home.effort === 'max' ? 'max' : 'high';
    const patch = stringify(buildProviderPatch(credential, reasoningEffort));
    runDshAuthPreflight(runner, binary, patch, resolution.value);

    const { configDir } = home;
    mkdirSync(configDir, { recursive: true });
    // The launcher sources this file and forwards DSH_API_KEY; the credential's
    // own env name never crosses into the agent's `env -i` wall.
    writePrivateFileNoFollow(
      join(configDir, 'dsh-api.env'),
      `export ${DSH_API_KEY_ENV}='${resolution.value.replaceAll("'", `'\\''`)}'\n`,
    );
    writeFileSync(join(configDir, 'dsh-provider.patch.yml'), patch, {
      mode: 0o600,
    });
    // The resolved ABSOLUTE path is what the launcher execs, so launch-time PATH
    // is irrelevant — same contract as Kimi's $KIMI_BINARY.
    return { DSH_BINARY: binary };
  }
}
