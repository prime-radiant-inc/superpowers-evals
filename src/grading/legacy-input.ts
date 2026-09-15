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
import { basename, dirname, join, relative, resolve } from 'node:path';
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
  assertLogicalEvidence,
  evidenceDigest,
  inventoryFiles,
  readRegularFile,
  writeAvailability,
  writeDerivedIndex,
} from './files.ts';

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

type SourceAuthentication =
  | { kind: 'attempt'; manifest: AttemptManifest }
  | {
      kind: 'export';
      manifest: BundleManifest;
      entry: BundleManifest['entries'][number];
    }
  | null;

type SourceInfo = {
  sourceRoot: string;
  authentication: SourceAuthentication;
};

type SelectedFile = { sourcePath: string; destinationPath: string };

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

function parseJsonFile<T>(
  path: string,
  parser: (value: unknown) => T,
  label: string,
): T {
  requireRegularFile(path, label);
  try {
    return parser(
      JSON.parse(
        readRegularFile(dirname(path), basename(path)).toString('utf8'),
      ) as unknown,
    );
  } catch (error: unknown) {
    throw new Error(`${label} is invalid: ${message(error)}`);
  }
}

function parseManifest(
  path: string,
):
  | { kind: 'attempt'; manifest: AttemptManifest }
  | { kind: 'export'; manifest: BundleManifest } {
  const raw = readRegularFile(dirname(path), basename(path)).toString('utf8');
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

function sourceAuthentication(runPath: string): SourceInfo {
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
      verifyAttemptManifest(sourceRoot, parsed.manifest);
      return { sourceRoot, authentication: parsed };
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
    verifyExportManifest(payload, entry);
    return {
      sourceRoot: payload,
      authentication: { kind: 'export', manifest: parsed.manifest, entry },
    };
  }

  let current = dirname(sourceRoot);
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(current, 'manifest.json');
    if (stat(candidate) !== undefined) {
      const raw = readRegularFile(current, 'manifest.json').toString('utf8');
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
      verifyExportManifest(sourceRoot, entry);
      return {
        sourceRoot,
        authentication: { kind: 'export', manifest, entry },
      };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { sourceRoot, authentication: null };
}

function verifyHash(
  path: string,
  expectedSize: number,
  expectedHash: string,
): void {
  const root = dirname(path);
  const rel = basename(path);
  const bytes = readRegularFile(root, rel);
  if (bytes.length !== expectedSize) {
    throw new Error(`authenticated manifest size mismatch for ${path}`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedHash) {
    throw new Error(`authenticated manifest checksum mismatch for ${path}`);
  }
}

function verifyAttemptManifest(root: string, manifest: AttemptManifest): void {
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
      verifyHash(full, expected.size, expected.sha256);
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
}

function verifyExportManifest(
  root: string,
  entry: BundleManifest['entries'][number],
): void {
  const expected = new Map(Object.entries(entry.files));
  const seen = new Set<string>();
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
      const bytes = readRegularFile(root, path);
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expectedHash) {
        throw new Error(`authenticated export checksum mismatch for ${path}`);
      }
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
}

function readLegacyVerdict(root: string): FinalVerdict {
  const path = join(root, 'verdict.json');
  const verdict = parseJsonFile(
    path,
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

function walkSelectedFiles(
  root: string,
  onFile: (sourcePath: string, displayPath: string) => void,
  skipDependencies: boolean,
  onOmittedCredential?: (displayPath: string) => void,
): number {
  let count = 0;
  const walk = (directory: string, displayDirectory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error: unknown) {
      throw new Error(
        `cannot list retained evidence ${directory}: ${message(error)}`,
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const sourcePath = join(directory, entry.name);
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
        throw new Error(`retained evidence contains a symlink: ${displayPath}`);
      }
      if (entry.isDirectory()) {
        walk(sourcePath, displayPath);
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
  walk(root, '');
  return count;
}

function assertSelfContainedGit(workdir: string): void {
  const gitPath = join(workdir, '.git');
  const git = stat(gitPath);
  if (git === undefined) return;
  if (git.isSymbolicLink()) throw new Error('external Git link is a symlink');
  if (git.isFile()) {
    const body = readRegularFile(workdir, '.git').toString('utf8');
    if (/^\s*gitdir\s*:/im.test(body)) {
      throw new Error('external Git link is not self-contained');
    }
    throw new Error('Git metadata is not a self-contained directory');
  }
  if (!git.isDirectory())
    throw new Error('Git metadata is not a regular directory');
  for (const pointer of [
    join(gitPath, 'commondir'),
    join(gitPath, 'gitdir'),
    join(gitPath, 'objects', 'info', 'alternates'),
  ]) {
    const pointerStat = stat(pointer);
    if (pointerStat === undefined) continue;
    if (pointerStat.isSymbolicLink() || !pointerStat.isFile()) {
      throw new Error(
        `external Git link is not a regular pointer: ${relative(workdir, pointer)}`,
      );
    }
    const body = readRegularFile(dirname(pointer), basename(pointer))
      .toString('utf8')
      .trim();
    if (body !== '')
      throw new Error(
        `external Git link found in ${relative(workdir, pointer)}`,
      );
  }
}

function copySelected(
  selected: readonly SelectedFile[],
  destinationRoot: string,
): void {
  ensureDestinationDirectory(destinationRoot);
  for (const file of selected) {
    const bytes = readRegularFile(
      dirname(file.sourcePath),
      basename(file.sourcePath),
    );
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
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
  }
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
): void {
  if (selected.some((file) => file.destinationPath === destinationPath)) {
    throw new Error(`duplicate retained evidence path: ${destinationPath}`);
  }
  selected.push({ sourcePath, destinationPath });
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

/** Import a terminal legacy run into a private grading snapshot. */
export function prepareLegacyInput(
  runPath: string,
  allocation: GradeAllocation,
): GradingInput {
  const info = sourceAuthentication(runPath);
  const verdict = readLegacyVerdict(info.sourceRoot);
  const runId =
    info.authentication?.kind === 'export'
      ? info.authentication.entry.run_id
      : info.authentication?.kind === 'attempt'
        ? info.authentication.manifest.run_id
        : basename(info.sourceRoot);
  const safeRunId = SafeIdSchema.safeParse(runId).success ? runId : null;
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

  const workdir = join(info.sourceRoot, 'coding-agent-workdir');
  if (stat(workdir) !== undefined) {
    requireRealDirectory(workdir, 'retained workdir');
    assertSelfContainedGit(workdir);
  }

  const selected: SelectedFile[] = [];
  const omittedCredentialPaths: string[] = [];
  const trajectory = join(info.sourceRoot, 'trajectory.json');
  if (stat(trajectory) !== undefined) {
    requireRegularFile(trajectory, 'trajectory.json');
    addSelected(selected, trajectory, 'trajectory.json');
  }

  if (info.authentication?.kind === 'export') {
    const rawSessions = join(info.sourceRoot, 'raw-sessions');
    if (stat(rawSessions) !== undefined) {
      requireRealDirectory(rawSessions, 'raw session tree');
      walkSelectedFiles(
        rawSessions,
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
      requireRealDirectory(root, `raw session tree ${rootPath}`);
      walkSelectedFiles(
        root,
        (sourcePath, displayPath) =>
          addSelected(
            selected,
            sourcePath,
            `raw-sessions/${label}/${displayPath}`,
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
      workdir,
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
  const destinationRoot = join(
    resolve(allocation.gradeDir),
    'input',
    'evidence',
  );
  copySelected(selected, destinationRoot);

  const completion = finishCompletion(verdict);
  const limitations: string[] = [];
  if (completion === 'unknown') {
    limitations.push('legacy source has no retained subject completion record');
  }
  if (stat(trajectory) === undefined)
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
  if (stat(trajectory) === undefined) {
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
      'recorded as source identity and historical checks, not checker evidence',
    ),
  );
  availabilityFiles.push(
    omittedEntry(
      'checks.json',
      'historical deterministic checks are carried in the grading request, not checker evidence',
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

  const sourcePath = resolve(info.sourceRoot);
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
