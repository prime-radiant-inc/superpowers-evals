// Grading-only credential transport.  A grading scope names checker
// selections, never a subject agent or an OAuth projection.  The appliance
// resolves the blessed bundle once, then writes one private JSON environment
// map per checker.  The maps are mounted read-only in the grading container;
// the grading service is responsible for reading only the map selected by its
// frozen scope.
import {
  chmodSync,
  lstatSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  assertCredentialBundleBoundary,
  closePin,
  pinAbsoluteDir,
  readBundleEnvForProjection,
  writePinnedFile,
} from './credential-scope.ts';
import { ApplianceError } from './errors.ts';
import { ensurePrivateDirNoFollow } from './safe-fs.ts';
import {
  CredentialScopeSchema,
  type GradingCredentialMaterial,
  type GradingCredentialScope,
  GradingCredentialScopeSchema,
  type LoadedApplianceStateConfig,
} from './types.ts';

const CHECKER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function gradingFault(message: string): ApplianceError {
  return new ApplianceError('config_invalid', 'grading-credentials', message);
}

function pathContains(ancestor: string, value: string): boolean {
  return value === ancestor || value.startsWith(`${ancestor}${sep}`);
}

// Resolve a path through its nearest existing, no-follow directory.  The
// stage root is usually created by this module, so a missing tail is normal;
// its existing parent still gives us a stable identity for overlap checks.
function boundaryPath(path: string, label: string): string {
  const target = resolve(path);
  let cursor = target;
  while (true) {
    const stats = lstatSync(cursor, { throwIfNoEntry: false });
    if (stats !== undefined) {
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw gradingFault(`${label} must be a real directory: ${path}`);
      }
      try {
        return join(realpathSync(cursor), relative(cursor, target));
      } catch {
        throw gradingFault(`${label} could not be canonicalized: ${path}`);
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw gradingFault(`${label} has no existing parent: ${path}`);
    }
    cursor = parent;
  }
}

function assertPrivateStageBoundary(
  loaded: LoadedApplianceStateConfig,
  stageRoot: string,
): void {
  if (!isAbsolute(stageRoot) || stageRoot.includes('\0')) {
    throw gradingFault(
      `grading private root must be an absolute path: ${stageRoot}`,
    );
  }
  const root = boundaryPath(loaded.config.root, 'appliance root');
  const stage = boundaryPath(stageRoot, 'grading private root');
  if (!pathContains(root, stage)) {
    throw gradingFault(
      `grading private root must be inside the appliance root: ${stageRoot}`,
    );
  }
  const protectedPaths: readonly [string, string][] = [
    ['evals repo', loaded.config.evals.path],
    ['superpowers repo', loaded.config.superpowers.path],
    ['gauntlet repo', loaded.config.gauntlet.path],
    ['results root', loaded.config.container.results_root],
    ['credential bundle', loaded.config.credential_bundle.path],
    ['state/jobs', loaded.paths.jobs],
    ['state/locks', loaded.paths.locks],
    ['state/provenance', loaded.paths.provenance],
    [
      'scoped credential state',
      join(loaded.config.root, 'state', 'credentials-scoped'),
    ],
  ];
  for (const [label, configured] of protectedPaths) {
    const protectedPath = boundaryPath(configured, label);
    if (
      pathContains(stage, protectedPath) ||
      pathContains(protectedPath, stage)
    ) {
      throw gradingFault(
        `grading private root overlaps the ${label}: ${stageRoot}`,
      );
    }
  }
}

function validatedScope(scope: GradingCredentialScope): GradingCredentialScope {
  // The outer union owns the cross-field checks (duplicate ids and the
  // credentialed/credential-free metadata relationship).  Parsing the
  // grading option alone would otherwise allow those invariants to drift.
  const parsed = CredentialScopeSchema.parse(scope);
  if (parsed.kind !== 'grading') {
    throw gradingFault(
      `expected a grading credential scope, got ${parsed.kind}`,
    );
  }
  return GradingCredentialScopeSchema.parse(parsed);
}

function materialChecks(scope: GradingCredentialScope): typeof scope.checks {
  return scope.checks.filter((check) => check.credential !== null);
}

function clearPrivateStage(stagePath: string): void {
  for (const name of readdirSync(stagePath)) {
    const path = join(stagePath, name);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats?.isFile() === true || stats?.isSymbolicLink() === true) {
      // unlink removes a planted link itself and never follows it. Nested
      // directories are not a valid transport shape and are left for the
      // operator rather than recursively deleting an unexpected tree.
      unlinkSync(path);
    }
  }
}

/**
 * Resolve only the approved source names selected by a grading scope.  This
 * is the only grading path that reads the blessed bundle.  Empty scopes return
 * before bundle validation, so deterministic grading remains possible after
 * a bundle is removed.
 */
export function loadGradingCredentialBundleEnv(
  loaded: LoadedApplianceStateConfig,
  scope: GradingCredentialScope,
): Readonly<Record<string, string>> {
  const checked = validatedScope(scope);
  const checks = materialChecks(checked);
  if (checks.length === 0) return {};
  assertCredentialBundleBoundary(loaded.config);
  const names = [
    ...new Set(
      checks.map((check) => {
        if (check.api_key_env === null) {
          throw gradingFault(
            `credentialed grading check '${check.check_id}' has no approved API-key source name`,
          );
        }
        return check.api_key_env;
      }),
    ),
  ];
  const values = readBundleEnvForProjection(
    loaded.config.credential_bundle.path,
    names,
  );
  return Object.fromEntries(values);
}

/**
 * Stage one private JSON environment map for every credentialed checker.
 * Files contain only QUORUM_CHECK_API_KEY and are created with the existing
 * descriptor-relative no-follow writer.  The returned path is intentionally
 * still present for zero-material callers, but no directory is created and
 * `checkerEnvFiles` is empty; container construction must omit that mount.
 */
export function stageGradingCredentials(args: {
  loaded: LoadedApplianceStateConfig;
  scope: GradingCredentialScope;
  bundleEnv: Readonly<Record<string, string | undefined>>;
  stageRoot: string;
}): GradingCredentialMaterial {
  const scope = validatedScope(args.scope);
  assertPrivateStageBoundary(args.loaded, args.stageRoot);
  const checks = materialChecks(scope);
  const checkerEnvFiles: Record<string, string> = {};
  if (checks.length === 0) {
    return { scope, privateRoot: resolve(args.stageRoot), checkerEnvFiles };
  }

  // Only a credentialed scope is allowed to reach the bundle boundary.  The
  // caller may have loaded the map through loadGradingCredentialBundleEnv;
  // this explicit argument keeps tests and the controller seam deterministic
  // and prevents this writer from consulting process.env.
  ensurePrivateDirNoFollow(
    args.loaded.config.root,
    args.stageRoot,
    'grading private credential root',
  );
  const stagePin = pinAbsoluteDir(
    resolve(args.stageRoot),
    'grading private credential root',
  );
  // Refuse an occupied stage before entering the rollback scope.  The stage
  // belongs to the caller until this invocation has successfully established
  // the empty-root precondition; cleanup must never remove pre-existing
  // material merely because a second staging attempt was refused.
  let stageEmpty: boolean;
  try {
    stageEmpty = readdirSync(stagePin.viaPath).length === 0;
  } catch (error: unknown) {
    closePin(stagePin);
    throw gradingFault(
      `grading private credential root could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!stageEmpty) {
    closePin(stagePin);
    throw gradingFault(
      `grading private credential root must be empty: ${args.stageRoot}`,
    );
  }
  try {
    chmodSync(resolve(args.stageRoot), 0o700);
    const selected: Array<{
      readonly checkId: string;
      readonly value: string;
    }> = [];
    // Validate every selected key before writing any secret. A missing second
    // checker key therefore cannot leave the first check's material behind
    // in a partially staged private root.
    for (const check of checks) {
      if (!CHECKER_ID.test(check.check_id) || check.check_id.includes('\0')) {
        throw gradingFault(
          `grading check id is not a safe private filename: ${check.check_id}`,
        );
      }
      const sourceName = check.api_key_env;
      if (sourceName === null) {
        throw gradingFault(
          `credentialed grading check '${check.check_id}' has no approved API-key source name`,
        );
      }
      const value = args.bundleEnv[sourceName];
      if (value === undefined || value === '') {
        throw gradingFault(
          `approved credential source '${sourceName}' is missing from the blessed bundle`,
        );
      }
      selected.push({ checkId: check.check_id, value });
    }
    for (const check of selected) {
      const path = join(resolve(args.stageRoot), `${check.checkId}.json`);
      writePinnedFile(
        stagePin,
        [`${check.checkId}.json`],
        `${JSON.stringify({ QUORUM_CHECK_API_KEY: check.value })}\n`,
        `grading checker credential ${check.checkId}`,
        0o600,
      );
      checkerEnvFiles[check.checkId] = path;
    }
  } catch (error) {
    try {
      // Keep cleanup anchored to the directory descriptor too. Resolving the
      // caller's pathname again here would let a concurrent replacement turn
      // an otherwise harmless cleanup into a traversal of an attacker-owned
      // directory.
      clearPrivateStage(stagePin.viaPath);
    } catch (cleanupError: unknown) {
      throw gradingFault(
        `grading credential staging failed and private cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    if (error instanceof ApplianceError) throw error;
    throw gradingFault(
      `grading credential staging failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    closePin(stagePin);
  }
  return { scope, privateRoot: resolve(args.stageRoot), checkerEnvFiles };
}
