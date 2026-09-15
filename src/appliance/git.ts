import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { CommandResult, CommandRunner } from '../agents/command-runner.ts';
import { ApplianceError, type ApplianceErrorCode } from './errors.ts';
import { assertNoFollowDirChain } from './safe-fs.ts';

interface ManagedRepo {
  readonly path: string;
  readonly remote: string;
  readonly ref: string;
  readonly label: string;
}

interface RefRepo {
  readonly path: string;
  readonly remote: string;
}

interface RefCandidate {
  readonly kind: 'branch' | 'tag' | 'sha';
  readonly sha: string;
}

export interface PinnedGitFile {
  readonly path: string;
  readonly relativePath: string;
  readonly blobSha: string;
}

function resultSummary(result: CommandResult): string {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  return [
    `status=${result.status ?? 'null'}`,
    `stdout=${stdout === '' ? '<empty>' : stdout}`,
    `stderr=${stderr === '' ? '<empty>' : stderr}`,
  ].join(' ');
}

function git(repoPath: string, args: readonly string[], runner: CommandRunner) {
  return runner.run('git', ['-C', repoPath, ...args]);
}

function throwGitError(
  code: ApplianceErrorCode,
  action: string,
  result: CommandResult,
): never {
  throw new ApplianceError(code, 'git', `${action}: ${resultSummary(result)}`);
}

function requireGit(
  repoPath: string,
  args: readonly string[],
  runner: CommandRunner,
  code: ApplianceErrorCode,
  action: string,
): CommandResult {
  const result = git(repoPath, args, runner);
  if (result.status !== 0) {
    throwGitError(code, action, result);
  }
  return result;
}

function maybeRevParse(
  repoPath: string,
  ref: string,
  runner: CommandRunner,
): string | null {
  const result = git(repoPath, ['rev-parse', '--verify', ref], runner);
  if (result.status !== 0) {
    return null;
  }
  const sha = result.stdout.trim();
  return sha === '' ? null : sha;
}

function isFullSha(ref: string): boolean {
  return /^[0-9a-fA-F]{40}$/.test(ref);
}

function gitBlobSha(bytes: Buffer): string {
  return createHash('sha1')
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex');
}

/**
 * Bind one executable checkout file to a specific commit. `git status` is
 * intentionally run with ignored and untracked entries included: a file
 * outside the commit cannot become a hidden grading dependency merely by
 * living below the configured checkout. The returned SHA is the commit's
 * Git blob identity, after the current no-follow bytes are checked against it.
 */
export function verifyPinnedGitFile(args: {
  readonly repoPath: string;
  readonly commit: string;
  readonly path: string;
  readonly label: string;
  readonly runner: CommandRunner;
}): PinnedGitFile {
  if (!isFullSha(args.commit)) {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} cannot be pinned to a non-commit revision: ${args.commit}`,
    );
  }
  const repo = resolve(args.repoPath);
  const path = resolve(args.path);
  const relativePath = relative(repo, path);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} is outside the pinned checkout: ${args.path}`,
    );
  }
  const gitPath = relativePath.split(sep).join('/');
  try {
    assertNoFollowDirChain(repo, resolve(path, '..'), 'grading dependency');
  } catch (error: unknown) {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} has an unsafe parent path: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} must be a tracked regular file: ${args.path}`,
    );
  }
  const status = git(
    repo,
    [
      'status',
      '--porcelain=v1',
      '--ignored=matching',
      '--untracked-files=all',
      '--',
      gitPath,
    ],
    args.runner,
  );
  if (status.status !== 0) {
    throwGitError(
      'checkout_failed',
      `failed to inspect pinned dependency ${args.path}`,
      status,
    );
  }
  if (status.stdout.trim() !== '') {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} is modified, untracked, or ignored in the submitted checkout: ${args.path}`,
    );
  }
  const object = `${args.commit}:${gitPath}`;
  const type = git(repo, ['cat-file', '-t', object], args.runner);
  if (type.status !== 0 || type.stdout.trim() !== 'blob') {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} is not a tracked blob in pinned evals commit ${args.commit}: ${args.path}`,
    );
  }
  const committed = git(repo, ['rev-parse', '--verify', object], args.runner);
  if (
    committed.status !== 0 ||
    !/^[0-9a-fA-F]{40}$/.test(committed.stdout.trim())
  ) {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} has no readable blob identity in pinned evals commit ${args.commit}: ${args.path}`,
    );
  }
  const bytes = readFileSync(path);
  const blobSha = committed.stdout.trim().toLowerCase();
  if (gitBlobSha(bytes) !== blobSha) {
    throw new ApplianceError(
      'config_invalid',
      'grading-dependencies',
      `${args.label} bytes do not match pinned evals commit ${args.commit}: ${args.path}`,
    );
  }
  return { path, relativePath: gitPath, blobSha };
}

export function ensureCleanWorktree(path: string, runner: CommandRunner): void {
  const result = requireGit(
    path,
    ['status', '--porcelain'],
    runner,
    'checkout_failed',
    `failed to inspect worktree ${path}`,
  );
  const status = result.stdout.trim();
  if (status !== '') {
    throw new ApplianceError(
      'repo_dirty',
      'git',
      `dirty worktree at ${path}: ${status}`,
    );
  }
}

export function fetchRepo(
  path: string,
  remote: string,
  runner: CommandRunner,
): void {
  requireGit(
    path,
    ['fetch', '--prune', '--tags', remote],
    runner,
    'fetch_failed',
    `failed to fetch ${remote} in ${path}`,
  );
}

export function fastForwardManagedRepo(
  repo: ManagedRepo,
  runner: CommandRunner,
): string {
  requireGit(
    repo.path,
    ['checkout', repo.ref],
    runner,
    'checkout_failed',
    `failed to checkout ${repo.label} ref ${repo.ref}`,
  );
  requireGit(
    repo.path,
    ['merge', '--ff-only', `${repo.remote}/${repo.ref}`],
    runner,
    'fetch_failed',
    `failed to fast-forward ${repo.label} from ${repo.remote}/${repo.ref}`,
  );
  return requireGit(
    repo.path,
    ['rev-parse', 'HEAD'],
    runner,
    'checkout_failed',
    `failed to resolve ${repo.label} HEAD`,
  ).stdout.trim();
}

// The managed checkout's CURRENT HEAD, without fetching, fast-forwarding, or
// otherwise moving it. This is the source identity a credential request is
// pinned to: the scope was resolved by reading this exact tree, so Task 5 can
// refuse to execute a job whose checkout has since moved. A commit sha is the
// only answer that can prove that, so anything else fails closed rather than
// persisting an unverifiable anchor.
export function currentCheckoutSha(
  repoPath: string,
  label: string,
  runner: CommandRunner,
): string {
  const sha = requireGit(
    repoPath,
    ['rev-parse', 'HEAD'],
    runner,
    'checkout_failed',
    `failed to resolve current ${label} HEAD`,
  ).stdout.trim();
  if (!isFullSha(sha)) {
    throw new ApplianceError(
      'checkout_failed',
      'git',
      `${label} HEAD in ${repoPath} did not resolve to a commit sha: ${sha === '' ? '<empty>' : sha}`,
    );
  }
  return sha.toLowerCase();
}

export function resolveSuperpowersRef(
  repo: RefRepo,
  requestedRef: string,
  runner: CommandRunner,
): string {
  const candidates: RefCandidate[] = [];
  const branchSha = maybeRevParse(
    repo.path,
    `refs/remotes/${repo.remote}/${requestedRef}`,
    runner,
  );
  if (branchSha !== null) {
    candidates.push({ kind: 'branch', sha: branchSha });
  }

  const tagSha = maybeRevParse(
    repo.path,
    `refs/tags/${requestedRef}^{commit}`,
    runner,
  );
  if (tagSha !== null) {
    candidates.push({ kind: 'tag', sha: tagSha });
  }

  if (isFullSha(requestedRef)) {
    const result = git(
      repo.path,
      ['cat-file', '-e', `${requestedRef}^{commit}`],
      runner,
    );
    if (result.status === 0) {
      candidates.push({ kind: 'sha', sha: requestedRef.toLowerCase() });
    }
  }

  if (candidates.length > 1) {
    throw new ApplianceError(
      'ref_ambiguous',
      'git',
      `${requestedRef} is ambiguous in ${repo.path}: ${candidates
        .map((candidate) => candidate.kind)
        .join(', ')}`,
    );
  }
  if (candidates.length === 0) {
    throw new ApplianceError(
      'ref_not_found',
      'git',
      `${requestedRef} not found in ${repo.path}`,
    );
  }
  const candidate = candidates[0];
  if (candidate === undefined) {
    throw new ApplianceError(
      'ref_not_found',
      'git',
      `${requestedRef} not found in ${repo.path}`,
    );
  }
  return candidate.sha;
}

export function checkoutDetached(
  repoPath: string,
  sha: string,
  runner: CommandRunner,
): void {
  requireGit(
    repoPath,
    ['checkout', '--detach', sha],
    runner,
    'checkout_failed',
    `failed to checkout detached ${sha}`,
  );
  const head = requireGit(
    repoPath,
    ['rev-parse', 'HEAD'],
    runner,
    'checkout_failed',
    `failed to verify detached checkout ${sha}`,
  ).stdout.trim();
  if (head.toLowerCase() !== sha.toLowerCase()) {
    throw new ApplianceError(
      'checkout_failed',
      'git',
      `detached checkout mismatch in ${repoPath}: expected ${sha}, got ${head}`,
    );
  }
}
