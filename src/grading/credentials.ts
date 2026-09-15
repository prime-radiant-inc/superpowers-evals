import type { Credential as RegistryCredential } from '../contracts/credential.ts';
import type { Connection } from '../contracts/grading.ts';
import { mantleBaseUrl, resolveApiKeyEnvName } from '../credentials/resolve.ts';

type CheckerKind = 'gauntlet-assess' | 'executable';

export type ProjectedCheckerCredential = {
  env: Record<string, string>;
  connection: Connection | null;
};

function missingSecret(name: string): Error {
  return new Error(`checker credential env var ${name} is unset/empty`);
}

function readSecret(
  name: string,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): string {
  const value = sourceEnv[name];
  if (value === undefined || value === '') throw missingSecret(name);
  return value;
}

function endpointFor(credential: RegistryCredential): string | null {
  if (credential.api === 'mantle') {
    if (credential.region === undefined || credential.region === '') {
      throw new Error('mantle checker credential requires a region');
    }
    return mantleBaseUrl(credential.region);
  }
  return credential.base_url ?? null;
}

function connectionFor(
  credential: RegistryCredential,
  endpoint: string | null,
): Connection {
  return {
    model: credential.model,
    api: credential.api,
    endpoint,
  };
}

function assertNoKeyPool(credential: RegistryCredential): void {
  if (credential.key_pool !== undefined) {
    throw new Error('key-pool checker credentials are unsupported');
  }
}

function projectExecutableCredential(
  credential: RegistryCredential,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): ProjectedCheckerCredential {
  assertNoKeyPool(credential);
  const endpoint = endpointFor(credential);
  if (credential.api === 'mantle') {
    if (credential.auth !== 'bedrock-bearer') {
      throw new Error(
        `unsupported mantle checker credential auth '${credential.auth}'`,
      );
    }
    const envName = credential.api_key_env ?? 'AWS_BEARER_TOKEN_BEDROCK';
    return {
      env: { QUORUM_CHECK_API_KEY: readSecret(envName, sourceEnv) },
      connection: connectionFor(credential, endpoint),
    };
  }
  if (credential.auth !== 'api-key') {
    throw new Error(
      `unsupported executable checker credential auth '${credential.auth}'`,
    );
  }
  if (credential.api_key_env === undefined) {
    throw new Error(
      'custom executable API-key credentials require an explicit api_key_env',
    );
  }
  return {
    env: {
      QUORUM_CHECK_API_KEY: readSecret(credential.api_key_env, sourceEnv),
    },
    connection: connectionFor(credential, endpoint),
  };
}

function projectGauntletCredential(
  credential: RegistryCredential,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): ProjectedCheckerCredential {
  assertNoKeyPool(credential);
  if (credential.api === 'mantle') {
    if (credential.auth !== 'bedrock-bearer') {
      throw new Error(
        `unsupported Mantle Gauntlet credential auth '${credential.auth}'`,
      );
    }
    const endpoint = endpointFor(credential);
    const envName = credential.api_key_env ?? 'AWS_BEARER_TOKEN_BEDROCK';
    return {
      env: {
        ANTHROPIC_API_KEY: readSecret(envName, sourceEnv),
        ANTHROPIC_BASE_URL: endpoint as string,
      },
      connection: connectionFor(credential, endpoint),
    };
  }
  if (credential.api !== 'anthropic' || credential.auth !== 'api-key') {
    throw new Error(
      `unsupported Gauntlet checker credential route ${credential.api}/${credential.auth}`,
    );
  }
  const envName = resolveApiKeyEnvName(credential, 'ANTHROPIC_API_KEY');
  if (envName === null) {
    throw new Error('Gauntlet Anthropic API-key credential has no key env');
  }
  const endpoint = endpointFor(credential);
  const env: Record<string, string> = {
    ANTHROPIC_API_KEY: readSecret(envName, sourceEnv),
  };
  if (endpoint !== null) env['ANTHROPIC_BASE_URL'] = endpoint;
  return {
    env,
    connection: connectionFor(credential, endpoint),
  };
}

/**
 * Project one selected credential into a checker-only environment. The
 * caller supplies the already-scoped environment snapshot; this function
 * never reads the ambient process environment and never copies it wholesale.
 */
export function projectCheckerCredential(args: {
  credential: RegistryCredential | null;
  checker: CheckerKind;
  sourceEnv: Readonly<Record<string, string | undefined>>;
}): ProjectedCheckerCredential {
  if (args.checker !== 'executable' && args.checker !== 'gauntlet-assess') {
    throw new Error(`unsupported checker credential adapter: ${args.checker}`);
  }
  if (args.credential === null) {
    return { env: {}, connection: null };
  }
  return args.checker === 'executable'
    ? projectExecutableCredential(args.credential, args.sourceEnv)
    : projectGauntletCredential(args.credential, args.sourceEnv);
}
