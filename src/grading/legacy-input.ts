import { createHash } from 'node:crypto';
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  closePin,
  type PinnedDir,
  pinAbsoluteDir,
  pinChildDir,
} from '../appliance/credential-scope.ts';
import { createDurableMarker } from '../campaign/journal.ts';
import { jcsCanonicalize } from '../contracts/campaign/digest.ts';
import type { GradeAllocation } from '../contracts/grading.ts';
import {
  type GradingInput,
  GradingInputSchema,
  SafeIdSchema,
} from '../contracts/grading.ts';
import { type FinalVerdict, FinalVerdictSchema } from '../contracts/verdict.ts';
import {
  type BundleManifest,
  BundleManifestSchema,
  denylistHit,
} from '../export-runs/manifest.ts';
import {
  type AttemptManifest,
  AttemptManifestSchema,
} from '../runner/manifest.ts';
import {
  type Availability,
  type AvailabilityEntry,
  assertContainedDirectoryPath,
  assertLogicalEvidence,
  evidenceDigest,
  inventoryFiles,
  readPinnedRegularFile,
  writeAvailability,
  writeDerivedIndex,
} from './files.ts';
import { assertGradeAllocationDisjoint } from './store.ts';

const DEPENDENCY_NAMES = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
]);

const DIRECT_SESSION_ROOTS: readonly [string, string][] = [
  ['home/.codex/sessions', 'codex'],
  ['home/.claude/projects', 'claude'],
  ['home/.gemini/sessions', 'gemini'],
  ['home/.kimi/sessions', 'kimi'],
  ['home/.kimi-code/sessions', 'kimi-code'],
  ['home/.pi/agent/sessions', 'pi'],
  ['home/.quorum/session-exports', 'opencode'],
  ['home/.copilot/session-state', 'copilot'],
  ['home/.hermes/sessions-export', 'hermes'],
  ['home/.gemini/antigravity-cli/brain', 'antigravity'],
  ['home/.gemini/tmp', 'gemini-tmp'],
  ['home/.serf/exports', 'serf'],
];

export type SourceFileIdentity = {
  path: string;
  size: number;
  sha256: string;
};

export type SourceAuthentication =
  | { kind: 'attempt'; manifest: AttemptManifest }
  | {
      kind: 'export';
      manifest: BundleManifest;
      entry: BundleManifest['entries'][number];
    }
  | null;

export type SourceInfo = {
  sourceRoot: string;
  identityRoot: string;
  authentication: SourceAuthentication;
  authenticatedFiles: ReadonlyMap<string, SourceFileIdentity> | null;
  stagedSelection?:
    | { mode: 'conversation' }
    | { mode: 'legacy'; omittedCredentialPaths: readonly string[] };
};

export type SelectedFile = {
  sourcePath: string;
  destinationPath: string;
  allowUncovered: boolean;
};

export type LegacySourceSelection = {
  selected: readonly SelectedFile[];
  omittedCredentialPaths: readonly string[];
  outputCount: number;
  trajectoryPresent: boolean;
};

function assertRunIdComponent(runId: string): void {
  if (
    runId.length === 0 ||
    runId === '.' ||
    runId === '..' ||
    runId.includes('/') ||
    runId.includes('\\') ||
    runId.includes('\0')
  ) {
    throw new Error(`export run ID is not a safe path component: ${runId}`);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stat(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

function requireRealDirectory(path: string, label: string): void {
  const value = stat(path);
  if (value === undefined || value.isSymbolicLink() || !value.isDirectory()) {
    throw new Error(`${label} must be a real directory: ${path}`);
  }
}

function requireRegularFile(path: string, label: string): void {
  const value = stat(path);
  if (value === undefined || value.isSymbolicLink() || !value.isFile()) {
    throw new Error(`${label} must be a regular file: ${path}`);
  }
}

function parseManifest(
  path: string,
):
  | { kind: 'attempt'; manifest: AttemptManifest }
  | { kind: 'export'; manifest: BundleManifest } {
  const raw = readPinnedRegularFile(dirname(path), basename(path)).toString(
    'utf8',
  );
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    throw new Error(`authenticated manifest is not JSON: ${message(error)}`);
  }

  if (typeof value === 'object' && value !== null && 'entries' in value) {
    const manifest = BundleManifestSchema.parse(value);
    return { kind: 'export', manifest };
  }
  const manifest = AttemptManifestSchema.parse(value);
  return { kind: 'attempt', manifest };
}

function findExportEntry(
  manifest: BundleManifest,
  runId: string,
): BundleManifest['entries'][number] {
  const entry = manifest.entries.find(
    (candidate) => candidate.run_id === runId,
  );
  if (entry === undefined) {
    throw new Error(`export manifest has no entry for run ${runId}`);
  }
  return entry;
}

export function authenticateRetainedSource(runPath: string): SourceInfo {
  const sourceRoot = resolve(runPath);
  requireRealDirectory(sourceRoot, 'retained run');

  const localManifest = join(sourceRoot, 'manifest.json');
  if (stat(localManifest) !== undefined) {
    const parsed = parseManifest(localManifest);
    if (parsed.kind === 'attempt') {
      if (parsed.manifest.run_id !== basename(sourceRoot)) {
        throw new Error(
          `attempt manifest run ID ${parsed.manifest.run_id} does not match ${basename(sourceRoot)}`,
        );
      }
      const authenticatedFiles = verifyAttemptManifest(
        sourceRoot,
        parsed.manifest,
      );
      return {
        sourceRoot,
        identityRoot: sourceRoot,
        authentication: parsed,
        authenticatedFiles,
      };
    }
    const entry =
      parsed.manifest.entries.length === 1 &&
      parsed.manifest.entries[0]?.run_id !== basename(sourceRoot)
        ? (parsed.manifest.entries[0] as BundleManifest['entries'][number])
        : findExportEntry(parsed.manifest, basename(sourceRoot));
    assertRunIdComponent(entry.run_id);
    // A bundle root is also accepted when it contains exactly one run. This
    // keeps the adapter useful to callers that select an exported bundle.
    const payload = join(sourceRoot, 'runs', entry.run_id);
    requireRealDirectory(payload, 'exported run payload');
    const authenticatedFiles = verifyExportManifest(payload, entry);
    return {
      sourceRoot: payload,
      identityRoot: payload,
      authentication: { kind: 'export', manifest: parsed.manifest, entry },
      authenticatedFiles,
    };
  }

  let current = dirname(sourceRoot);
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(current, 'manifest.json');
    if (stat(candidate) !== undefined) {
      const raw = readPinnedRegularFile(current, 'manifest.json').toString(
        'utf8',
      );
      let value: unknown;
      try {
        value = JSON.parse(raw) as unknown;
      } catch (error: unknown) {
        throw new Error(
          `authenticated export manifest is not JSON: ${message(error)}`,
        );
      }
      let manifest: BundleManifest;
      try {
        manifest = BundleManifestSchema.parse(value);
      } catch (error: unknown) {
        throw new Error(
          `authenticated export manifest is invalid: ${message(error)}`,
        );
      }
      const entry = findExportEntry(manifest, basename(sourceRoot));
      assertRunIdComponent(entry.run_id);
      const authenticatedFiles = verifyExportManifest(sourceRoot, entry);
      return {
        sourceRoot,
        identityRoot: sourceRoot,
        authentication: { kind: 'export', manifest, entry },
        authenticatedFiles,
      };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return {
    sourceRoot,
    identityRoot: sourceRoot,
    authentication: null,
    authenticatedFiles: null,
  };
}

function verifyHash(
  root: string,
  path: string,
  expectedSize: number,
  expectedHash: string,
): void {
  const bytes = readPinnedRegularFile(root, path);
  if (bytes.length !== expectedSize) {
    throw new Error(`authenticated manifest size mismatch for ${path}`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedHash) {
    throw new Error(`authenticated manifest checksum mismatch for ${path}`);
  }
}

function verifyAttemptManifest(
  root: string,
  manifest: AttemptManifest,
): Map<string, SourceFileIdentity> {
  const files = new Map(manifest.files.map((file) => [file.path, file]));
  const links = new Map(
    (manifest.symlinks ?? []).map((link) => [link.path, link.target]),
  );
  const seenFiles = new Set<string>();
  const seenLinks = new Set<string>();
  const walk = (
    directory: string,
    displayDirectory: string,
    isRoot: boolean,
  ): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error: unknown) {
      throw new Error(
        `authenticated manifest cannot list ${directory}: ${message(error)}`,
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = displayDirectory
        ? `${displayDirectory}/${entry.name}`
        : entry.name;
      const full = join(directory, entry.name);
      if (
        isRoot &&
        entry.name === 'home' &&
        ![...files.keys()].some(
          (candidate) => candidate === 'home' || candidate.startsWith('home/'),
        )
      ) {
        // The runner intentionally omits throwaway homes from attempt manifests.
        continue;
      }
      if (entry.name === 'manifest.json' && isRoot) continue;
      if (entry.isSymbolicLink()) {
        const expected = links.get(path);
        if (expected === undefined || readlinkSync(full) !== expected) {
          throw new Error(`authenticated manifest symlink mismatch: ${path}`);
        }
        seenLinks.add(path);
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, path, false);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(
          `authenticated manifest contains non-regular path: ${path}`,
        );
      }
      const expected = files.get(path);
      if (expected === undefined) {
        throw new Error(
          `authenticated manifest contains unlisted file: ${path}`,
        );
      }
      verifyHash(root, path, expected.size, expected.sha256);
      seenFiles.add(path);
    }
  };
  walk(root, '', true);
  if (
    seenFiles.size !== files.size ||
    [...files.keys()].some((path) => !seenFiles.has(path))
  ) {
    throw new Error('authenticated manifest is missing a listed file');
  }
  if (
    seenLinks.size !== links.size ||
    [...links.keys()].some((path) => !seenLinks.has(path))
  ) {
    throw new Error('authenticated manifest is missing a listed symlink');
  }
  return new Map(manifest.files.map((file) => [file.path, { ...file }]));
}

function verifyExportManifest(
  root: string,
  entry: BundleManifest['entries'][number],
): Map<string, SourceFileIdentity> {
  const expected = new Map(Object.entries(entry.files));
  const seen = new Set<string>();
  const authenticated = new Map<string, SourceFileIdentity>();
  const walk = (directory: string, displayDirectory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error: unknown) {
      throw new Error(
        `authenticated export cannot list ${directory}: ${message(error)}`,
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of entries) {
      const path = displayDirectory
        ? `${displayDirectory}/${item.name}`
        : item.name;
      const full = join(directory, item.name);
      if (item.isSymbolicLink()) {
        throw new Error(`authenticated export contains a symlink: ${path}`);
      }
      if (item.isDirectory()) {
        walk(full, path);
        continue;
      }
      if (!item.isFile()) {
        throw new Error(
          `authenticated export contains a non-regular path: ${path}`,
        );
      }
      const expectedHash = expected.get(path);
      if (expectedHash === undefined) {
        throw new Error(`authenticated export contains unlisted file: ${path}`);
      }
      const bytes = readPinnedRegularFile(root, path);
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expectedHash) {
        throw new Error(`authenticated export checksum mismatch for ${path}`);
      }
      authenticated.set(path, {
        path,
        size: bytes.length,
        sha256: actual,
      });
      seen.add(path);
    }
  };
  walk(root, '');
  if (
    seen.size !== expected.size ||
    [...expected.keys()].some((path) => !seen.has(path))
  ) {
    throw new Error('authenticated export manifest is missing a listed file');
  }
  return authenticated;
}

function sourceFileIdentity(path: string, bytes: Buffer): SourceFileIdentity {
  return {
    path,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function sameSourceFileIdentity(
  a: SourceFileIdentity,
  b: SourceFileIdentity,
): boolean {
  return a.path === b.path && a.size === b.size && a.sha256 === b.sha256;
}

function assertAuthenticatedFile(
  info: SourceInfo,
  path: string,
  bytes: Buffer,
): void {
  const expected = info.authenticatedFiles?.get(path);
  if (info.authenticatedFiles !== null && expected === undefined) {
    throw new Error(`authenticated source inventory omits ${path}`);
  }
  if (
    expected !== undefined &&
    !sameSourceFileIdentity(expected, sourceFileIdentity(path, bytes))
  ) {
    throw new Error(`authenticated source checksum mismatch for ${path}`);
  }
}

export function readAuthenticatedSourceFile(
  info: SourceInfo,
  path: string,
): Buffer {
  const bytes = readPinnedRegularFile(info.sourceRoot, path);
  assertAuthenticatedFile(info, path, bytes);
  return bytes;
}

function parseAuthenticatedJsonFile<T>(
  info: SourceInfo,
  path: string,
  parser: (value: unknown) => T,
  label: string,
): T {
  try {
    return parser(
      JSON.parse(
        readAuthenticatedSourceFile(info, path).toString('utf8'),
      ) as unknown,
    );
  } catch (error: unknown) {
    throw new Error(`${label} is invalid: ${message(error)}`);
  }
}

export function readTerminalVerdict(info: SourceInfo): FinalVerdict {
  const verdict = parseAuthenticatedJsonFile(
    info,
    'verdict.json',
    (value) => FinalVerdictSchema.parse(value),
    'verdict.json',
  );
  if (
    verdict.finished_at === undefined ||
    verdict.finished_at.trim() === '' ||
    !Number.isFinite(Date.parse(verdict.finished_at))
  ) {
    throw new Error('retained run is active: verdict has no valid finished_at');
  }
  return verdict;
}

/** Traverse a selected source subtree through pinned directory descriptors.
 * Retained-source preparation supports the Linux and Darwin pinned traversal
 * platforms only, so every ancestor stays pinned between listing and reading.
 */
function walkSelectedFilesPinned(
  sourceRoot: string,
  rootPath: string,
  onFile: (sourcePath: string, displayPath: string) => void,
  skipDependencies: boolean,
  onOmittedCredential?: (displayPath: string) => void,
): number {
  const pins: PinnedDir[] = [];
  const rootPin = pinAbsoluteDir(resolve(sourceRoot), 'retained evidence');
  pins.push(rootPin);
  let selectedPin = rootPin;
  try {
    for (const component of rootPath.split('/')) {
      const child = pinChildDir(
        selectedPin,
        component,
        'retained evidence',
        true,
      );
      if (child === null) {
        throw new Error(`retained evidence path is missing: ${rootPath}`);
      }
      pins.push(child);
      selectedPin = child;
    }

    let count = 0;
    const walk = (
      directory: PinnedDir,
      relativeDirectory: string,
      displayDirectory: string,
    ): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(directory.viaPath, { withFileTypes: true });
      } catch (error: unknown) {
        throw new Error(
          `cannot list retained evidence ${relativeDirectory}: ${message(error)}`,
        );
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const sourcePath = `${relativeDirectory}/${entry.name}`;
        const displayPath = displayDirectory
          ? `${displayDirectory}/${entry.name}`
          : entry.name;
        if (skipDependencies && DEPENDENCY_NAMES.has(entry.name)) continue;
        if (denylistHit(displayPath) !== null) {
          if (entry.isDirectory()) continue;
          if (entry.isSymbolicLink()) {
            throw new Error(
              `retained evidence contains a symlink: ${displayPath}`,
            );
          }
          if (!entry.isFile()) {
            throw new Error(
              `retained evidence contains a non-regular path: ${displayPath}`,
            );
          }
          onOmittedCredential?.(displayPath);
          continue;
        }
        if (entry.isSymbolicLink()) {
          throw new Error(
            `retained evidence contains a symlink: ${displayPath}`,
          );
        }
        if (entry.isDirectory()) {
          const child = pinChildDir(
            directory,
            entry.name,
            'retained evidence',
            true,
          );
          if (child === null) {
            throw new Error(`retained evidence path is missing: ${sourcePath}`);
          }
          try {
            walk(child, sourcePath, displayPath);
          } finally {
            closePin(child);
          }
        } else if (entry.isFile()) {
          onFile(sourcePath, displayPath);
          count += 1;
        } else {
          throw new Error(
            `retained evidence contains a non-regular path: ${displayPath}`,
          );
        }
      }
    };
    walk(selectedPin, rootPath, '');
    return count;
  } finally {
    for (let index = pins.length - 1; index >= 0; index -= 1) {
      const pin = pins[index];
      if (pin !== undefined) closePin(pin);
    }
  }
}

function walkSelectedFiles(
  sourceRoot: string,
  rootPath: string,
  onFile: (sourcePath: string, displayPath: string) => void,
  skipDependencies: boolean,
  onOmittedCredential?: (displayPath: string) => void,
): number {
  return walkSelectedFilesPinned(
    sourceRoot,
    rootPath,
    onFile,
    skipDependencies,
    onOmittedCredential,
  );
}

function assertSelfContainedGit(source: SourceInfo, workdirPath: string): void {
  assertContainedDirectoryPath(source.sourceRoot, workdirPath);
  const gitPath = join(source.sourceRoot, workdirPath, '.git');
  const git = stat(gitPath);
  if (git === undefined) return;
  if (git.isSymbolicLink()) throw new Error('external Git link is a symlink');
  if (git.isFile()) {
    const body = readAuthenticatedSourceFile(
      source,
      `${workdirPath}/.git`,
    ).toString('utf8');
    if (/^\s*gitdir\s*:/im.test(body)) {
      throw new Error('external Git link is not self-contained');
    }
    throw new Error('Git metadata is not a self-contained directory');
  }
  if (!git.isDirectory())
    throw new Error('Git metadata is not a regular directory');
  for (const pointer of [
    `${workdirPath}/.git/commondir`,
    `${workdirPath}/.git/gitdir`,
    `${workdirPath}/.git/objects/info/alternates`,
  ]) {
    const fullPointer = join(source.sourceRoot, pointer);
    const pointerStat = stat(fullPointer);
    if (pointerStat === undefined) continue;
    if (pointerStat.isSymbolicLink() || !pointerStat.isFile()) {
      throw new Error(`external Git link is not a regular pointer: ${pointer}`);
    }
    const body = readAuthenticatedSourceFile(source, pointer)
      .toString('utf8')
      .trim();
    if (body !== '') throw new Error(`external Git link found in ${pointer}`);
  }
}

function copySelected(
  source: SourceInfo,
  selected: readonly SelectedFile[],
  destinationRoot: string,
): Map<string, SourceFileIdentity> {
  ensureDestinationDirectory(destinationRoot);
  const uncovered = new Map<string, SourceFileIdentity>();
  const pending: { file: SelectedFile; bytes: Buffer }[] = [];
  for (const file of selected) {
    const bytes = readSelectedSourceFile(source, file, uncovered);
    const destination = join(
      destinationRoot,
      ...file.destinationPath.split('/'),
    );
    ensureDestinationDirectory(dirname(destination));
    if (stat(destination) !== undefined) {
      throw new Error(
        `duplicate retained evidence path: ${file.destinationPath}`,
      );
    }
    pending.push({ file, bytes });
  }
  for (const { file, bytes } of pending) {
    const destination = join(
      destinationRoot,
      ...file.destinationPath.split('/'),
    );
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
  }
  return uncovered;
}

export function isAllowlistedRawSessionPath(path: string): boolean {
  return DIRECT_SESSION_ROOTS.some(([rootPath]) =>
    path.startsWith(`${rootPath}/`),
  );
}

function readSelectedSourceFile(
  source: SourceInfo,
  file: SelectedFile,
  uncovered: Map<string, SourceFileIdentity>,
): Buffer {
  const bytes = readPinnedRegularFile(source.sourceRoot, file.sourcePath);
  const actual = sourceFileIdentity(file.sourcePath, bytes);
  const expected = source.authenticatedFiles?.get(file.sourcePath);
  if (expected === undefined) {
    if (
      source.authenticatedFiles !== null &&
      (!file.allowUncovered || !isAllowlistedRawSessionPath(file.sourcePath))
    ) {
      throw new Error(
        `authenticated source inventory omits ${file.sourcePath}`,
      );
    }
    if (source.authenticatedFiles !== null) {
      const prior = uncovered.get(file.sourcePath);
      if (prior !== undefined && !sameSourceFileIdentity(prior, actual)) {
        throw new Error(
          `uncovered retained source changed for ${file.sourcePath}`,
        );
      }
      uncovered.set(file.sourcePath, actual);
    }
    return bytes;
  }
  if (!sameSourceFileIdentity(expected, actual)) {
    throw new Error(
      `authenticated source checksum mismatch for ${file.sourcePath}`,
    );
  }
  return bytes;
}

function ensureDestinationDirectory(path: string): void {
  const components = path
    .split('/')
    .filter((component) => component.length > 0);
  let current = path.startsWith('/') ? '/' : '.';
  for (const component of components) {
    current = join(current, component);
    const existing = stat(current);
    if (existing === undefined) {
      mkdirSync(current, { mode: 0o700 });
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`destination path is not a real directory: ${current}`);
    }
  }
}

function addSelected(
  selected: SelectedFile[],
  sourcePath: string,
  destinationPath: string,
  allowUncovered = false,
): void {
  if (selected.some((file) => file.destinationPath === destinationPath)) {
    throw new Error(`duplicate retained evidence path: ${destinationPath}`);
  }
  selected.push({ sourcePath, destinationPath, allowUncovered });
}

function availableEntry(path: string): AvailabilityEntry {
  return { path, status: 'available' };
}

function missingEntry(path: string, reason: string): AvailabilityEntry {
  return { path, status: 'missing', reason };
}

function omittedEntry(path: string, reason: string): AvailabilityEntry {
  return { path, status: 'omitted', reason };
}

function selectedAvailability(
  selected: readonly SelectedFile[],
  entries: AvailabilityEntry[],
): void {
  for (const file of selected)
    entries.push(availableEntry(file.destinationPath));
}

function finishCompletion(verdict: FinalVerdict): GradingInput['completion'] {
  const conversation = verdict.conversation;
  if (conversation === undefined) return 'unknown';
  return conversation.status === 'completed' ? 'completed' : 'incomplete';
}

export function assertRetainedSourceIdentity(
  info: SourceInfo,
  verdict: FinalVerdict,
): void {
  if (info.authentication?.kind === 'export') {
    const entry = info.authentication.entry;
    for (const [name, value] of [
      ['scenario', verdict.scenario ?? null],
      ['coding_agent', verdict.coding_agent ?? null],
      ['credential', verdict.credential ?? null],
      ['os', verdict.os ?? null],
      ['started_at', verdict.started_at ?? null],
      ['finished_at', verdict.finished_at ?? null],
      ['final', verdict.final],
    ] as const) {
      if (entry[name] !== value) {
        throw new Error(`authenticated export identity mismatch for ${name}`);
      }
    }
  }
  if (info.authentication?.kind === 'attempt') {
    const expected = info.authentication.manifest.campaign;
    if (
      verdict.campaign === undefined ||
      jcsCanonicalize(expected) !== jcsCanonicalize(verdict.campaign)
    ) {
      throw new Error('authenticated attempt identity mismatch');
    }
  }
}

/** Apply the same selected-evidence traversal used by legacy normalization.
 * Staging consumes this plan so omitted dependency trees and unrelated homes
 * never enter its private source projection. */
export function selectLegacySource(info: SourceInfo): LegacySourceSelection {
  const workdirPath = 'coding-agent-workdir';
  const workdir = join(info.sourceRoot, workdirPath);
  if (stat(workdir) !== undefined) {
    assertContainedDirectoryPath(info.sourceRoot, workdirPath);
    assertSelfContainedGit(info, workdirPath);
  }

  const selected: SelectedFile[] = [];
  const omittedCredentialPaths: string[] = [];
  const trajectory = join(info.sourceRoot, 'trajectory.json');
  const trajectoryPresent = stat(trajectory) !== undefined;
  if (trajectoryPresent) {
    requireRegularFile(trajectory, 'trajectory.json');
    addSelected(selected, 'trajectory.json', 'trajectory.json');
  }

  if (info.authentication?.kind === 'export') {
    const rawSessions = join(info.sourceRoot, 'raw-sessions');
    if (stat(rawSessions) !== undefined) {
      assertContainedDirectoryPath(info.sourceRoot, 'raw-sessions');
      walkSelectedFiles(
        info.sourceRoot,
        'raw-sessions',
        (sourcePath, displayPath) =>
          addSelected(selected, sourcePath, `raw-sessions/${displayPath}`),
        false,
        (displayPath) =>
          omittedCredentialPaths.push(`raw-sessions/${displayPath}`),
      );
    }
  } else {
    for (const [rootPath, label] of DIRECT_SESSION_ROOTS) {
      const root = join(info.sourceRoot, rootPath);
      if (stat(root) === undefined) continue;
      assertContainedDirectoryPath(info.sourceRoot, rootPath);
      walkSelectedFiles(
        info.sourceRoot,
        rootPath,
        (sourcePath, displayPath) =>
          addSelected(
            selected,
            sourcePath,
            `raw-sessions/${label}/${displayPath}`,
            true,
          ),
        false,
        (displayPath) =>
          omittedCredentialPaths.push(`raw-sessions/${label}/${displayPath}`),
      );
    }
  }

  let outputCount = 0;
  if (stat(workdir) !== undefined) {
    outputCount = walkSelectedFiles(
      info.sourceRoot,
      workdirPath,
      (sourcePath, displayPath) =>
        addSelected(selected, sourcePath, `output/${displayPath}`),
      true,
      (displayPath) => omittedCredentialPaths.push(`output/${displayPath}`),
    );
  }

  selected.sort((a, b) =>
    a.destinationPath < b.destinationPath
      ? -1
      : a.destinationPath > b.destinationPath
        ? 1
        : 0,
  );
  return {
    selected,
    omittedCredentialPaths,
    outputCount,
    trajectoryPresent,
  };
}

export function legacySelectionSourceFiles(
  info: SourceInfo,
  selection: LegacySourceSelection,
): SourceFileIdentity[] {
  const uncovered = new Map<string, SourceFileIdentity>();
  return selection.selected
    .map((file) =>
      sourceFileIdentity(
        file.sourcePath,
        readSelectedSourceFile(info, file, uncovered),
      ),
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Import a terminal legacy run into a private grading snapshot. */
export function prepareLegacyInput(
  runPath: string,
  allocation: GradeAllocation,
): GradingInput {
  const safeAllocation = assertGradeAllocationDisjoint(runPath, allocation);
  const info = authenticateRetainedSource(runPath);
  const verdict = readTerminalVerdict(info);
  return prepareLegacyInputFromSource(info, verdict, safeAllocation);
}

export function prepareLegacyInputFromSource(
  info: SourceInfo,
  verdict: FinalVerdict,
  allocation: GradeAllocation,
): GradingInput {
  const safeAllocation = assertGradeAllocationDisjoint(
    info.sourceRoot,
    allocation,
  );
  const runId =
    info.authentication?.kind === 'export'
      ? info.authentication.entry.run_id
      : info.authentication?.kind === 'attempt'
        ? info.authentication.manifest.run_id
        : basename(info.identityRoot);
  const safeRunId = SafeIdSchema.safeParse(runId).success ? runId : null;
  assertRetainedSourceIdentity(info, verdict);
  const selection = selectLegacySource(info);
  const selected = selection.selected;
  const omittedCredentialPaths =
    info.stagedSelection?.mode === 'legacy'
      ? [...info.stagedSelection.omittedCredentialPaths]
      : [...selection.omittedCredentialPaths];
  if (info.stagedSelection?.mode === 'conversation') {
    throw new Error('staged retained source mode changed during preparation');
  }
  const outputCount = selection.outputCount;
  const destinationRoot = join(
    resolve(safeAllocation.gradeDir),
    'input',
    'evidence',
  );
  const uncoveredHomeFiles = copySelected(info, selected, destinationRoot);
  createDurableMarker(
    join(destinationRoot, 'checks.json'),
    `${JSON.stringify(verdict.checks, null, 2)}\n`,
  );

  const completion = finishCompletion(verdict);
  const limitations: string[] = [];
  if (completion === 'unknown') {
    limitations.push('legacy source has no retained subject completion record');
  }
  if (!selection.trajectoryPresent)
    limitations.push('trajectory.json is missing');
  if (outputCount === 0)
    limitations.push('coding-agent-workdir has no retained regular files');
  if (
    !selected.some((file) => file.destinationPath.startsWith('raw-sessions/'))
  ) {
    limitations.push('allowlisted Coding-Agent raw sessions are missing');
  }
  if (info.authentication === null) {
    limitations.push(
      'source has no authenticated manifest; snapshot binds bytes observed at import',
    );
  }
  if (uncoveredHomeFiles.size > 0) {
    limitations.push(
      'attempt manifest intentionally excludes throwaway home; allowlisted raw sessions were admitted and hash-bound at import',
    );
  }
  if (omittedCredentialPaths.length > 0) {
    limitations.push(
      'credential-shaped retained files were omitted from checker evidence',
    );
  }
  limitations.push(
    'prior verdict, Gauntlet reports, credentials and dependency trees are omitted from checker evidence',
  );

  const availabilityFiles: AvailabilityEntry[] = [];
  selectedAvailability(selected, availabilityFiles);
  availabilityFiles.push(availableEntry('checks.json'));
  if (!selection.trajectoryPresent) {
    availabilityFiles.push(
      missingEntry(
        'trajectory.json',
        'legacy source did not retain a trajectory',
      ),
    );
  }
  if (outputCount === 0) {
    availabilityFiles.push(
      missingEntry(
        'output',
        'legacy source did not retain regular workdir output',
      ),
    );
  }
  if (
    !selected.some((file) => file.destinationPath.startsWith('raw-sessions/'))
  ) {
    availabilityFiles.push(
      missingEntry(
        'raw-sessions',
        'no allowlisted Coding-Agent session files were retained',
      ),
    );
  }
  availabilityFiles.push(
    omittedEntry(
      'verdict.json',
      'recorded as source identity and prior judgment, not checker evidence',
    ),
  );
  if (omittedCredentialPaths.length > 0) {
    availabilityFiles.push(
      omittedEntry(
        'credentials',
        'credential-shaped retained files are excluded from checker evidence',
      ),
    );
  }
  availabilityFiles.push(
    omittedEntry(
      'gauntlet-agent',
      'prior Gauntlet reports are excluded from new grading evidence',
    ),
  );
  availabilityFiles.push(
    omittedEntry(
      'home',
      'throwaway homes and credentials are excluded from new grading evidence',
    ),
  );
  availabilityFiles.push(
    omittedEntry(
      'dependency-trees',
      'reproducible dependency trees are omitted from the snapshot',
    ),
  );
  availabilityFiles.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const availability: Availability = {
    schema_version: 1,
    completion,
    limitations: [...limitations],
    files: availabilityFiles,
  };
  writeAvailability(destinationRoot, availability);

  let files = inventoryFiles(destinationRoot).filter(
    (file) => file.path !== 'index.json',
  );
  writeDerivedIndex(destinationRoot, files);
  files = inventoryFiles(destinationRoot).filter(
    (file) => file.path !== 'index.json',
  );
  assertLogicalEvidence(destinationRoot, files);

  const sourcePath = resolve(info.identityRoot);
  const source = {
    key: sourcePath,
    path: sourcePath,
    run_id: safeRunId,
    mode: 'legacy' as const,
  };
  const provenance = {
    adapter: 'legacy',
    authenticated: info.authentication !== null,
    authentication:
      info.authentication === null
        ? null
        : info.authentication.kind === 'attempt'
          ? 'attempt-manifest'
          : 'export-manifest',
    scenario: verdict.scenario ?? null,
    coding_agent: verdict.coding_agent ?? null,
    credential: verdict.credential ?? null,
    os: verdict.os ?? null,
    final_status: verdict.final,
    finished_at: verdict.finished_at ?? null,
    ...(info.authentication?.kind === 'attempt'
      ? {
          manifest_coverage:
            uncoveredHomeFiles.size > 0
              ? 'attempt-manifest-plus-curated-home-sessions'
              : 'attempt-manifest',
          ...(uncoveredHomeFiles.size > 0
            ? {
                uncovered_home_session_files: [
                  ...uncoveredHomeFiles.keys(),
                ].sort(),
              }
            : {}),
        }
      : {}),
    ...(info.authentication?.kind === 'attempt'
      ? { campaign: info.authentication.manifest.campaign }
      : {}),
    ...(info.authentication?.kind === 'export'
      ? {
          bundle_source_host: info.authentication.manifest.source_host,
          bundle_source_results_dir:
            info.authentication.manifest.source_results_dir,
          bundle_run_source_path: info.authentication.entry.source_path,
        }
      : {}),
  };
  return GradingInputSchema.parse({
    source,
    root: destinationRoot,
    sha256: evidenceDigest(files),
    files,
    completion,
    checks: verdict.checks,
    limitations,
    provenance,
  });
}
