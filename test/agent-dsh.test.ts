import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { CommandClientTimeoutError } from '../src/agents/command-runner.ts';
import { DshAgent, resolveDshBinary } from '../src/agents/dsh.ts';
import { ProvisionError } from '../src/agents/index.ts';
import type { AgentConfig } from '../src/contracts/agent-config.ts';
import type { Credential } from '../src/contracts/credential.ts';
import { FakeCommandRunner } from './fake-command-runner.ts';
import { makeTempHome } from './provision-helpers.ts';

const KEY_ENV = 'QUORUM_TEST_DSH_KEY';

// `sh` is always on PATH, so the non-binary validations stay reachable; the
// binary-resolution tests override it or set DSH_BINARY.
function dshConfig(overrides?: Partial<AgentConfig>): AgentConfig {
  return {
    name: 'dsh',
    runtime_family: 'dsh',
    binary: 'sh',
    home_config_subdir: '.dsh',
    session_log_dir: '${QUORUM_AGENT_HOME}/.dsh/sessions-export',
    session_log_glob: 'session-*.jsonl',
    normalizer: 'dsh',
    required_env: [],
    os_support: ['linux'],
    max_time: '10m',
    ...overrides,
  };
}

function dshCredential(overrides?: Partial<Credential>): Credential {
  return {
    model: 'test-model',
    harnesses: ['dsh'],
    api: 'openai-chat',
    base_url: 'https://gateway.example/v1',
    auth: 'api-key',
    api_key_env: KEY_ENV,
    compat: {},
    ...overrides,
  };
}

function withEnvValue(
  name: string,
  value: string | undefined,
  body: () => void,
): void {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    body();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

/** A preflight responder that answers like a healthy DSH: a completed `final`
 *  event plus a session file under the pinned DSH_HOME. */
function healthyPreflight() {
  return new FakeCommandRunner((_command, _args, options) => {
    const dshHome = options?.env?.['DSH_HOME'];
    if (dshHome !== undefined) {
      const dir = join(dshHome, 'sessions', '--cwd--', 'session-preflight');
      mkdirSync(dir, { recursive: true });
      Bun.write(join(dir, 'session.v4.jsonl.zstd'), 'x');
    }
    return {
      status: 0,
      stdout:
        '{"type":"status","phase":"step_start","turn":1,"step":1}\n' +
        '{"type":"final","sessionId":"session-preflight","reason":{"kind":"completed"},"text":"OK"}\n',
      stderr: '',
    };
  });
}

/** The patch array the adapter wrote, as parsed YAML. */
function readPatch(configDir: string): Array<Record<string, unknown>> {
  return parseYaml(
    readFileSync(join(configDir, 'dsh-provider.patch.yml'), 'utf8'),
  ) as Array<Record<string, unknown>>;
}

// --- binary resolution -------------------------------------------------------

test('resolveDshBinary returns an absolute path for a YAML binary on PATH', () => {
  const resolved = resolveDshBinary('sh');
  expect(resolved.startsWith('/')).toBe(true);
  expect(resolved.endsWith('sh')).toBe(true);
});

test('resolveDshBinary refuses a YAML binary that is not on PATH', () => {
  expect(() => resolveDshBinary('quorum-no-such-dsh-binary')).toThrow(
    /not found on PATH/,
  );
});

test('resolveDshBinary honors a DSH_BINARY path override', () => {
  withEnvValue('DSH_BINARY', '/bin/sh', () => {
    expect(resolveDshBinary('quorum-no-such-dsh-binary')).toBe('/bin/sh');
  });
});

test('resolveDshBinary honors a DSH_BINARY command-name override', () => {
  withEnvValue('DSH_BINARY', 'sh', () => {
    expect(resolveDshBinary('quorum-no-such-dsh-binary').endsWith('sh')).toBe(
      true,
    );
  });
});

test('resolveDshBinary refuses a DSH_BINARY path that is not a file', () => {
  withEnvValue('DSH_BINARY', '/quorum/no/such/dsh', () => {
    expect(() => resolveDshBinary('sh')).toThrow(
      /does not name an executable file/,
    );
  });
});

test('resolveDshBinary ignores a blank DSH_BINARY', () => {
  withEnvValue('DSH_BINARY', '   ', () => {
    expect(resolveDshBinary('sh').endsWith('sh')).toBe(true);
  });
});

// --- provisioning refusals ---------------------------------------------------

test('provision refuses superpowers root staging', () => {
  const { home, cleanup } = makeTempHome({
    superpowers: { mode: 'root', root: '/tmp/superpowers' },
  });
  try {
    expect(() =>
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential(),
      ),
    ).toThrow(/superpowers root staging is not implemented/);
  } finally {
    cleanup();
  }
});

test('provision refuses a missing credential', () => {
  const { home, cleanup } = makeTempHome();
  try {
    expect(() =>
      new DshAgent(dshConfig()).provision(home, healthyPreflight(), undefined),
    ).toThrow(ProvisionError);
  } finally {
    cleanup();
  }
});

test('provision refuses a non-api-key auth', () => {
  const { home, cleanup } = makeTempHome();
  try {
    expect(() =>
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential({ auth: 'oauth' }),
      ),
    ).toThrow(/auth 'oauth' is not supported/);
  } finally {
    cleanup();
  }
});

test('provision refuses a non-openai-chat api', () => {
  const { home, cleanup } = makeTempHome();
  try {
    expect(() =>
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential({ api: 'anthropic' }),
      ),
    ).toThrow(/api 'anthropic' is not supported/);
  } finally {
    cleanup();
  }
});

test('provision refuses an api-key credential without base_url', () => {
  const { home, cleanup } = makeTempHome();
  try {
    expect(() =>
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential({ base_url: undefined }),
      ),
    ).toThrow(/requires base_url/);
  } finally {
    cleanup();
  }
});

test('provision fails closed when the credential names no api_key_env', () => {
  const { home, cleanup } = makeTempHome();
  try {
    expect(() =>
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential({ api_key_env: undefined }),
      ),
    ).toThrow(/no api_key_env and harness has no conventional key env/);
  } finally {
    cleanup();
  }
});

test('provision fails closed when the api key env var is unset', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, undefined, () => {
      expect(() =>
        new DshAgent(dshConfig()).provision(
          home,
          healthyPreflight(),
          dshCredential(),
        ),
      ).toThrow(/is unset\/empty/);
    });
  } finally {
    cleanup();
  }
});

// --- auth preflight ----------------------------------------------------------

test('provision refuses when the preflight exits non-zero', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      const runner = new FakeCommandRunner(() => ({
        status: 1,
        stdout: '',
        stderr: 'unauthorized',
      }));
      expect(() =>
        new DshAgent(dshConfig()).provision(home, runner, dshCredential()),
      ).toThrow(/auth preflight failed \(exit 1\)/);
    });
  } finally {
    cleanup();
  }
});

test('provision refuses when the preflight never reaches a completed final event', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      const runner = new FakeCommandRunner(() => ({
        status: 0,
        stdout: '{"type":"status","phase":"step_start","turn":1,"step":1}\n',
        stderr: '',
      }));
      expect(() =>
        new DshAgent(dshConfig()).provision(home, runner, dshCredential()),
      ).toThrow(/did not reach a completed final event/);
    });
  } finally {
    cleanup();
  }
});

test('a preflight timeout surfaces as a ProvisionError, not an unknown-stage error', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      const runner = new FakeCommandRunner(() => {
        throw new CommandClientTimeoutError('dsh', 120_000);
      });
      // The runner maps ProvisionError to stage 'setup' and everything else to
      // 'unknown', so this must stay a ProvisionError.
      expect(() =>
        new DshAgent(dshConfig()).provision(home, runner, dshCredential()),
      ).toThrow(ProvisionError);
      expect(() =>
        new DshAgent(dshConfig()).provision(home, runner, dshCredential()),
      ).toThrow(/preflight timed out after 120000ms/);
    });
  } finally {
    cleanup();
  }
});

test('provision refuses when the preflight session did not land in its isolated home', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      const runner = new FakeCommandRunner(() => ({
        status: 0,
        stdout:
          '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"OK"}\n',
        stderr: '',
      }));
      expect(() =>
        new DshAgent(dshConfig()).provision(home, runner, dshCredential()),
      ).toThrow(/wrote no session under its isolated/);
    });
  } finally {
    cleanup();
  }
});

test('the preflight runs the resolved binary with the patch and the key, in its own home', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      const runner = healthyPreflight();
      new DshAgent(dshConfig()).provision(home, runner, dshCredential());

      expect(runner.calls.length).toBe(1);
      const call = runner.calls[0];
      expect(call?.command.endsWith('sh')).toBe(true);
      expect(call?.args.slice(0, 5)).toEqual([
        'headless',
        '--patch',
        expect.stringContaining('dsh-provider.patch.yml') as unknown as string,
        '--json',
        '--approval-policy',
      ]);
      expect(call?.args.at(-1)).toBe('Reply with EXACTLY OK.');
      // The key crosses as DSH_API_KEY, never under the credential's own name.
      expect(call?.options?.env?.['DSH_API_KEY']).toBe('secret-value');
      expect(call?.options?.env?.[KEY_ENV]).toBeUndefined();
      // Its own throwaway home — never the run's configDir.
      const preflightHome = call?.options?.env?.['DSH_HOME'];
      expect(preflightHome).toBeDefined();
      expect(preflightHome?.startsWith(home.configDir)).toBe(false);
      expect(call?.options?.timeoutMs).toBeGreaterThan(0);
    });
  } finally {
    cleanup();
  }
});

// --- provisioned artifacts ---------------------------------------------------

test('provision returns the resolved binary as DSH_BINARY', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      const env = new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential(),
      );
      expect(env['DSH_BINARY']?.endsWith('sh')).toBe(true);
      expect(env['DSH_BINARY']?.startsWith('/')).toBe(true);
    });
  } finally {
    cleanup();
  }
});

test('provision seeds the key file and the patch at mode 0600', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, "secret'value", () => {
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential(),
      );

      const envFile = join(home.configDir, 'dsh-api.env');
      const patchFile = join(home.configDir, 'dsh-provider.patch.yml');
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      expect(statSync(patchFile).mode & 0o777).toBe(0o600);
      // A single quote in the key is shell-escaped, not injected.
      expect(readFileSync(envFile, 'utf8')).toBe(
        "export DSH_API_KEY='secret'\\''value'\n",
      );
    });
  } finally {
    cleanup();
  }
});

test('the patch carries the credential route and never the key value', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential(),
      );

      const raw = readFileSync(
        join(home.configDir, 'dsh-provider.patch.yml'),
        'utf8',
      );
      expect(raw).not.toContain('secret-value');
      const patch = readPatch(home.configDir);
      const provider = (
        (patch[0]?.['config'] as Record<string, unknown>)[
          'providers'
        ] as Record<string, Record<string, unknown>>
      )['quorum-credential'];
      expect(provider?.['baseURL']).toBe('https://gateway.example/v1');
      expect(provider?.['apiKeyEnv']).toBe('DSH_API_KEY');
      const models = provider?.['models'] as Array<Record<string, unknown>>;
      expect(models[0]?.['id']).toBe('test-model');
      expect(models[0]?.['reasoningEfforts']).toEqual({
        high: 'high',
        max: 'max',
      });
    });
  } finally {
    cleanup();
  }
});

test('the patch maps the credential compat hints onto the model entry', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential({
          compat: {
            thinking_format: 'zai',
            max_tokens_field: 'max_completion_tokens',
          },
        }),
      );

      const patch = readPatch(home.configDir);
      const provider = (
        (patch[0]?.['config'] as Record<string, unknown>)[
          'providers'
        ] as Record<string, Record<string, unknown>>
      )['quorum-credential'];
      const models = provider?.['models'] as Array<Record<string, unknown>>;
      expect(models[0]?.['compat']).toEqual({
        thinkingFormat: 'zai',
        maxTokensField: 'max_completion_tokens',
      });
    });
  } finally {
    cleanup();
  }
});

test('an absent effort defaults the patch to high', () => {
  const { home, cleanup } = makeTempHome();
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential(),
      );
    });
    const config = readPatch(home.configDir)[1]?.['config'] as Record<
      string,
      unknown
    >;
    expect(config['reasoningEffort']).toBe('high');
  } finally {
    cleanup();
  }
});

test('effort max is written when the run requests it', () => {
  const { home, cleanup } = makeTempHome({ effort: 'max' });
  try {
    withEnvValue(KEY_ENV, 'secret-value', () => {
      new DshAgent(dshConfig()).provision(
        home,
        healthyPreflight(),
        dshCredential(),
      );
    });
    const config = readPatch(home.configDir)[1]?.['config'] as Record<
      string,
      unknown
    >;
    expect(config['reasoningEffort']).toBe('max');
  } finally {
    cleanup();
  }
});
