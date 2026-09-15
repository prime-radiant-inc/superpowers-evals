import { existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { getEnv } from '../env.ts';
import {
  assertCredentialBundleBoundary,
  readPinnedNoFollowFile,
} from './credential-scope.ts';
import { ApplianceError } from './errors.ts';
import {
  assertNoFollowDirChain,
  assertRealDirNoFollow,
  ensurePrivateDirNoFollow,
} from './safe-fs.ts';
import {
  ApplianceConfigSchema,
  CredentialBundleMetadataSchema,
  type LoadedApplianceConfig,
  type LoadedApplianceStateConfig,
} from './types.ts';

const DEFAULT_CONFIG_PATH = '/srv/quorum/config/appliance.json';

export interface LoadConfigOptions {
  readonly ensureState?: boolean;
}

function requirePath(path: string, label: string): void {
  if (!existsSync(path)) {
    throw new Error(`${label} does not exist: ${path}`);
  }
}

function configError(error: unknown): ApplianceError {
  if (error instanceof ApplianceError) {
    return new ApplianceError('config_invalid', 'config', error.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ApplianceError('config_invalid', 'config', message);
}

function overlaps(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

function gradingRootForConfig(
  config: ReturnType<typeof ApplianceConfigSchema.parse>,
): string {
  const root = resolve(config.root);
  const gradingRoot = resolve(config.grading_root ?? join(root, 'grades'));
  const withinRoot = relative(root, gradingRoot);
  if (
    withinRoot === '' ||
    withinRoot.startsWith(`..${sep}`) ||
    withinRoot === '..'
  ) {
    throw new Error(
      `grading_root must be a child of configured root: ${gradingRoot}`,
    );
  }
  // A missing grade root is allowed for read-only status/cancel and is
  // created by the submitting worker. Existing components still need the
  // same no-follow boundary as state namespaces.
  assertNoFollowDirChain(root, gradingRoot, 'grading_root');
  for (const [label, target] of [
    ['results root', config.container.results_root],
    ['credential state', join(root, 'state')],
    ['credential bundle', config.credential_bundle.path],
  ] as const) {
    if (overlaps(gradingRoot, target)) {
      throw new Error(`grading_root overlaps ${label}: ${gradingRoot}`);
    }
  }
  return gradingRoot;
}

/**
 * Load the STRUCTURAL appliance config: parse and validate the config file,
 * require the appliance root, and derive the state namespace paths. Never
 * stats or reads the credential bundle, so status/show/costs, jobs, locks,
 * import, prune, and identity-verified cancellation cannot be stranded by a
 * missing, unreadable, or unsafe bundle.
 */
export function loadStateConfig(
  configPath?: string,
  options: LoadConfigOptions = {},
): LoadedApplianceStateConfig {
  const resolvedConfigPath =
    configPath ?? getEnv('EVALS_APPLIANCE_CONFIG') ?? DEFAULT_CONFIG_PATH;

  try {
    const body = readPinnedNoFollowFile(
      dirname(resolvedConfigPath),
      [basename(resolvedConfigPath)],
      `appliance config ${resolvedConfigPath}`,
      true,
    );
    if (body === null)
      throw new Error(`appliance config missing: ${resolvedConfigPath}`);
    const parsedConfig = ApplianceConfigSchema.parse(JSON.parse(body));

    // The configured root and the state namespace are no-follow boundaries
    // for READS too: status/show/costs/cancel resolve records through these
    // paths, so even the read-only loader must refuse a symlinked component
    // that would let them consume redirected records.
    assertRealDirNoFollow(parsedConfig.root, 'configured root');

    const config = {
      ...parsedConfig,
      grading_root: gradingRootForConfig(parsedConfig),
    };

    const stateRoot = join(config.root, 'state');
    const paths = {
      jobs: join(stateRoot, 'jobs'),
      locks: join(stateRoot, 'locks'),
      provenance: join(stateRoot, 'provenance'),
    };
    if (options.ensureState === true) {
      // Mutating ensure: validated no-follow creation, never create or
      // chmod through a symlinked component.
      ensurePrivateDirNoFollow(config.root, stateRoot, 'state');
      ensurePrivateDirNoFollow(config.root, paths.jobs, 'state/jobs');
      ensurePrivateDirNoFollow(config.root, paths.locks, 'state/locks');
      ensurePrivateDirNoFollow(
        config.root,
        paths.provenance,
        'state/provenance',
      );
    } else {
      // Read-only: every EXISTING namespace component must be a real
      // directory reached without following a symlink; missing tails are
      // fine (mutation paths create them).
      assertNoFollowDirChain(config.root, stateRoot, 'state');
      assertNoFollowDirChain(config.root, paths.jobs, 'state/jobs');
      assertNoFollowDirChain(config.root, paths.locks, 'state/locks');
      assertNoFollowDirChain(config.root, paths.provenance, 'state/provenance');
    }

    return {
      config,
      configPath: resolvedConfigPath,
      paths,
    };
  } catch (error) {
    throw configError(error);
  }
}

/**
 * Load the CREDENTIAL-AWARE appliance config: the structural value plus
 * validated bundle metadata. The code repos must exist, the bundle boundary
 * must hold (real no-follow directory, no code/results overlap), and
 * metadata.json must be a no-follow regular file before it is read.
 * metadata.json is the ONLY bundle access — neither credentials.env nor any
 * OAuth payload is touched by config loading.
 */
export function loadCredentialConfig(
  configPath?: string,
  options: LoadConfigOptions = {},
): LoadedApplianceConfig {
  const state = loadStateConfig(configPath, options);
  try {
    requirePath(state.config.evals.path, 'evals repo');
    requirePath(state.config.superpowers.path, 'superpowers repo');
    requirePath(state.config.gauntlet.path, 'gauntlet repo');

    assertCredentialBundleBoundary(state.config);
    // Descriptor-relative no-follow read: the bundle directory is pinned and
    // metadata.json is opened relative to that pin, so neither a symlinked
    // final component nor a bundle directory swapped after validation can
    // redirect the read.
    const raw =
      readPinnedNoFollowFile(
        state.config.credential_bundle.path,
        ['metadata.json'],
        'credential bundle metadata',
        true,
      ) ?? '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (parseError) {
      throw new Error(
        `credential bundle metadata: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
      );
    }
    const result = CredentialBundleMetadataSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(`credential bundle metadata: ${result.error.message}`);
    }
    return { ...state, bundle: result.data };
  } catch (error) {
    throw configError(error);
  }
}
