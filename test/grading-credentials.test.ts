import { expect, test } from 'bun:test';
import type { Credential } from '../src/contracts/credential.ts';
import { CredentialSchema } from '../src/contracts/credential.ts';
import { mantleBaseUrl } from '../src/credentials/resolve.ts';
import { projectCheckerCredential } from '../src/grading/credentials.ts';

function credential(value: Record<string, unknown>): Credential {
  return CredentialSchema.parse({
    model: 'fixture-model',
    harnesses: ['fixture'],
    ...value,
  });
}

test('credential-free executable checks receive no authentication or connection', () => {
  expect(
    projectCheckerCredential({
      credential: null,
      checker: 'executable',
      sourceEnv: { HOST_SECRET: 'ambient-secret' },
    }),
  ).toEqual({ env: {}, connection: null });
});

test('custom executables receive only the selected explicit API key', () => {
  const first = projectCheckerCredential({
    credential: credential({
      api: 'openai-chat',
      auth: 'api-key',
      api_key_env: 'FIRST_CHECKER_KEY',
      base_url: 'https://provider.example/v1',
    }),
    checker: 'executable',
    sourceEnv: {
      FIRST_CHECKER_KEY: 'first-secret',
      SECOND_CHECKER_KEY: 'second-secret',
      ANTHROPIC_API_KEY: 'subject-secret',
      PATH: '/usr/bin',
    },
  });
  expect(first).toEqual({
    env: { QUORUM_CHECK_API_KEY: 'first-secret' },
    connection: {
      model: 'fixture-model',
      api: 'openai-chat',
      endpoint: 'https://provider.example/v1',
    },
  });
  expect(first.env['QUORUM_CHECK_API_KEY']).not.toBe('second-secret');
  expect(first.env['ANTHROPIC_API_KEY']).toBeUndefined();
  expect(first.env['PATH']).toBeUndefined();

  const second = projectCheckerCredential({
    credential: credential({
      api: 'openai-chat',
      auth: 'api-key',
      api_key_env: 'SECOND_CHECKER_KEY',
    }),
    checker: 'executable',
    sourceEnv: {
      FIRST_CHECKER_KEY: 'first-secret',
      SECOND_CHECKER_KEY: 'second-secret',
    },
  });
  expect(second.env).toEqual({ QUORUM_CHECK_API_KEY: 'second-secret' });
  expect(second.env['QUORUM_CHECK_API_KEY']).not.toBe('first-secret');
});

test('custom executables support Mantle bearer credentials through the checker key slot', () => {
  const result = projectCheckerCredential({
    credential: credential({
      api: 'mantle',
      auth: 'bedrock-bearer',
      api_key_env: 'FIXTURE_MANTLE_BEARER',
      region: 'us-east-1',
    }),
    checker: 'executable',
    sourceEnv: { FIXTURE_MANTLE_BEARER: 'mantle-secret' },
  });
  expect(result).toEqual({
    env: { QUORUM_CHECK_API_KEY: 'mantle-secret' },
    connection: {
      model: 'fixture-model',
      api: 'mantle',
      endpoint: mantleBaseUrl('us-east-1'),
    },
  });
});

test('Gauntlet uses canonical Anthropic API-key and Mantle endpoint projections', () => {
  const direct = projectCheckerCredential({
    credential: credential({
      api: 'anthropic',
      auth: 'api-key',
      api_key_env: 'FIXTURE_ANTHROPIC_KEY',
      base_url: 'https://anthropic.example',
    }),
    checker: 'gauntlet-assess',
    sourceEnv: { FIXTURE_ANTHROPIC_KEY: 'anthropic-secret' },
  });
  expect(direct).toEqual({
    env: {
      ANTHROPIC_API_KEY: 'anthropic-secret',
      ANTHROPIC_BASE_URL: 'https://anthropic.example',
    },
    connection: {
      model: 'fixture-model',
      api: 'anthropic',
      endpoint: 'https://anthropic.example',
    },
  });

  const mantle = projectCheckerCredential({
    credential: credential({
      api: 'mantle',
      auth: 'bedrock-bearer',
      api_key_env: 'FIXTURE_MANTLE_BEARER',
      region: 'us-west-2',
    }),
    checker: 'gauntlet-assess',
    sourceEnv: { FIXTURE_MANTLE_BEARER: 'mantle-secret' },
  });
  expect(mantle).toEqual({
    env: {
      ANTHROPIC_API_KEY: 'mantle-secret',
      ANTHROPIC_BASE_URL: mantleBaseUrl('us-west-2'),
    },
    connection: {
      model: 'fixture-model',
      api: 'mantle',
      endpoint: mantleBaseUrl('us-west-2'),
    },
  });
});

test('credential projection refuses missing secrets, key pools, OAuth and unsupported routes', () => {
  expect(() =>
    projectCheckerCredential({
      credential: credential({
        api: 'openai-chat',
        auth: 'api-key',
        api_key_env: 'MISSING_CHECKER_KEY',
      }),
      checker: 'executable',
      sourceEnv: {},
    }),
  ).toThrow(/MISSING_CHECKER_KEY|unset|empty/i);

  expect(() =>
    projectCheckerCredential({
      credential: credential({
        api: 'openai-chat',
        auth: 'api-key',
        key_pool: ['ONE_KEY', 'TWO_KEY'],
      }),
      checker: 'executable',
      sourceEnv: { ONE_KEY: 'one', TWO_KEY: 'two' },
    }),
  ).toThrow(/key.pool/i);

  expect(() =>
    projectCheckerCredential({
      credential: credential({
        api: 'anthropic',
        auth: 'oauth',
        provider: 'fixture-oauth',
      }),
      checker: 'gauntlet-assess',
      sourceEnv: {},
    }),
  ).toThrow(/oauth|unsupported/i);

  expect(() =>
    projectCheckerCredential({
      credential: credential({
        api: 'gemini',
        auth: 'api-key',
        api_key_env: 'GEMINI_KEY',
      }),
      checker: 'gauntlet-assess',
      sourceEnv: { GEMINI_KEY: 'gemini-secret' },
    }),
  ).toThrow(/unsupported|Gauntlet|gauntlet/i);
});

test('Mantle requires its region and explicit source environment remains the only lookup', () => {
  expect(() =>
    projectCheckerCredential({
      credential: {
        ...credential({
          api: 'mantle',
          auth: 'bedrock-bearer',
          api_key_env: 'FIXTURE_MANTLE_BEARER',
          region: 'us-east-1',
        }),
        region: undefined,
      } as Credential,
      checker: 'executable',
      sourceEnv: { FIXTURE_MANTLE_BEARER: 'mantle-secret' },
    }),
  ).toThrow(/region/i);

  expect(() =>
    projectCheckerCredential({
      credential: credential({
        api: 'anthropic',
        auth: 'api-key',
        api_key_env: 'FIXTURE_ANTHROPIC_KEY',
      }),
      checker: 'executable',
      sourceEnv: { OTHER_KEY: 'wrong-secret' },
    }),
  ).toThrow(/FIXTURE_ANTHROPIC_KEY|unset|empty/i);
});
