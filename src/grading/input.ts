import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  type ConversationRecord,
  ConversationRecordSchema,
  EvidenceIndexSchema,
} from '../contracts/conversation.ts';
import type { GradeAllocation } from '../contracts/grading.ts';
import {
  type CheckRecord,
  type GradingInput,
  GradingInputSchema,
  SafeIdSchema,
} from '../contracts/grading.ts';
import { CheckRecordSchema } from '../contracts/verdict.ts';
import {
  type Availability,
  type AvailabilityEntry,
  assertLogicalEvidence,
  copyRegularFiles,
  evidenceDigest,
  inventoryFiles,
  readAvailability,
  writeAvailability,
  writeDerivedIndex,
} from './files.ts';
import {
  authenticateRetainedSource,
  prepareLegacyInputFromSource,
  readAuthenticatedSourceFile,
  readTerminalVerdict,
  type SourceInfo,
} from './legacy-input.ts';
import { parseRubric } from './rubric.ts';
import { assertGradeAllocationDisjoint } from './store.ts';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function realDirectory(path: string, label: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a real directory: ${path}`);
  }
}

function parseJsonBytes<T>(
  bytes: Buffer | undefined,
  path: string,
  parser: (value: unknown) => T,
): T {
  if (bytes === undefined) {
    throw new Error(`${path} is missing`);
  }
  try {
    return parser(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch (error: unknown) {
    throw new Error(`${path} is invalid: ${errorMessage(error)}`);
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function writeIndexReplacingInitial(
  root: string,
  paths: readonly string[],
): void {
  const path = join(root, 'index.json');
  const stage = join(root, `.index.${process.pid}.${randomUUID()}.tmp`);
  const body = `${JSON.stringify({ files: sortedUnique(paths) }, null, 2)}\n`;
  const fd = openSync(stage, 'wx', 0o600);
  try {
    writeFileSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(stage, path);
}

function availabilityEntry(
  path: string,
  status: AvailabilityEntry['status'],
  reason?: string,
): AvailabilityEntry {
  return reason === undefined ? { path, status } : { path, status, reason };
}

function conversationAvailability(
  files: readonly string[],
  completion: GradingInput['completion'],
  limitations: readonly string[],
): Availability {
  const entries: AvailabilityEntry[] = files.map((path) =>
    availabilityEntry(path, 'available'),
  );
  const present = new Set(files);
  const hasPathOrDescendant = (path: string): boolean =>
    present.has(path) ||
    files.some((candidate) => candidate.startsWith(`${path}/`));
  for (const [path, reason] of [
    ['conversation.json', 'conversation completion record is absent'],
    ['checks.json', 'historical deterministic checks are absent'],
    ['trajectory.json', 'normalized Coding-Agent trajectory is absent'],
    ['output', 'delivered output snapshot is absent'],
  ] as const) {
    if (
      !hasPathOrDescendant(path) &&
      !entries.some((entry) => entry.path === path)
    ) {
      entries.push(availabilityEntry(path, 'missing', reason));
    }
  }
  for (const [path, reason] of [
    ['verdict.json', 'prior run verdict is provenance, not checker evidence'],
    [
      'gauntlet-agent',
      'prior Gauntlet reports are excluded from checker evidence',
    ],
    [
      'home',
      'throwaway homes and credentials are excluded from checker evidence',
    ],
    [
      'dependency-trees',
      'reproducible dependency trees are excluded from snapshots',
    ],
  ] as const) {
    entries.push(availabilityEntry(path, 'omitted', reason));
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema_version: 1,
    completion,
    limitations: [...limitations],
    files: entries,
  };
}

type ConversationEvidence = {
  root: string;
  files: ReturnType<typeof inventoryFiles>;
  conversation: ConversationRecord | null;
  checks: CheckRecord[];
  completion: GradingInput['completion'];
  limitations: string[];
  rubricSha256: string | null;
};

function assertAuthenticatedInventory(
  source: SourceInfo,
  sourcePrefix: string,
  files: ReturnType<typeof inventoryFiles>,
): ReadonlyMap<string, Buffer> {
  if (source.authenticatedFiles !== null) {
    const actualPaths = new Set(
      files.map((file) => `${sourcePrefix}/${file.path}`),
    );
    const expectedPaths = new Set(
      [...source.authenticatedFiles.keys()].filter(
        (path) => path === sourcePrefix || path.startsWith(`${sourcePrefix}/`),
      ),
    );
    if (
      actualPaths.size !== expectedPaths.size ||
      [...actualPaths].some((path) => !expectedPaths.has(path)) ||
      [...expectedPaths].some((path) => !actualPaths.has(path))
    ) {
      throw new Error(
        `authenticated source inventory mismatch below ${sourcePrefix}`,
      );
    }
  }
  const admitted = new Map<string, Buffer>();
  for (const file of files) {
    const bytes = readAuthenticatedSourceFile(
      source,
      `${sourcePrefix}/${file.path}`,
    );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== file.size || sha256 !== file.sha256) {
      throw new Error(
        `retained ${sourcePrefix} inventory changed for ${file.path}`,
      );
    }
    admitted.set(file.path, bytes);
  }
  return admitted;
}

function readConversationEvidence(source: SourceInfo): ConversationEvidence {
  realDirectory(source.sourceRoot, 'conversation run');
  const root = join(resolve(source.sourceRoot), 'evidence');
  realDirectory(root, 'conversation evidence');
  const all = inventoryFiles(root);
  const admitted = assertAuthenticatedInventory(source, 'evidence', all);
  const index = parseJsonBytes(
    admitted.get('index.json'),
    'evidence/index.json',
    (value) => EvidenceIndexSchema.parse(value),
  );
  const logical = all.filter((file) => file.path !== 'index.json');
  const actualPaths = logical.map((file) => file.path);
  if (
    sortedUnique(actualPaths).join('\0') !==
    sortedUnique(index.files).join('\0')
  ) {
    throw new Error(
      'conversation evidence index does not match retained files',
    );
  }
  const indexed = new Set(index.files);
  const hasPathOrDescendant = (path: string): boolean =>
    indexed.has(path) ||
    [...indexed].some((candidate) => candidate.startsWith(`${path}/`));
  const conversation = indexed.has('conversation.json')
    ? parseJsonBytes(
        admitted.get('conversation.json'),
        'evidence/conversation.json',
        (value) => ConversationRecordSchema.parse(value),
      )
    : null;
  const checks = indexed.has('checks.json')
    ? parseJsonBytes(
        admitted.get('checks.json'),
        'evidence/checks.json',
        (value) => z.array(CheckRecordSchema).parse(value),
      )
    : [];
  const completion =
    conversation === null
      ? 'unknown'
      : conversation.status === 'completed'
        ? 'completed'
        : 'incomplete';
  const limitations: string[] = [];
  if (conversation === null)
    limitations.push('conversation completion record is absent');
  if (!indexed.has('trajectory.json'))
    limitations.push('normalized Coding-Agent trajectory is absent');
  if (!indexed.has('checks.json'))
    limitations.push('historical deterministic checks are absent');
  if (!hasPathOrDescendant('output'))
    limitations.push('delivered output snapshot is absent');
  let rubricSha256: string | null = null;
  const rubricPath = join(
    resolve(source.sourceRoot),
    'conversation-input',
    'rubric.md',
  );
  const rubricStat = lstatSync(rubricPath, { throwIfNoEntry: false });
  if (rubricStat === undefined) {
    limitations.push('retained conversation rubric is absent');
  } else if (rubricStat.isSymbolicLink() || !rubricStat.isFile()) {
    throw new Error('retained conversation rubric must be a regular file');
  } else {
    rubricSha256 = parseRubric(
      readAuthenticatedSourceFile(
        source,
        'conversation-input/rubric.md',
      ).toString('utf8'),
    ).sha256;
  }
  return {
    root,
    files: logical,
    conversation,
    checks,
    completion,
    limitations,
    rubricSha256,
  };
}

function maybeAddInitialAvailability(
  evidence: ConversationEvidence,
  terminal: boolean,
): ConversationEvidence {
  if (evidence.files.some((file) => file.path === 'availability.json'))
    return evidence;
  if (terminal) return evidence;
  const availability = conversationAvailability(
    evidence.files.map((file) => file.path),
    evidence.completion,
    evidence.limitations,
  );
  writeAvailability(evidence.root, availability);
  const logical = inventoryFiles(evidence.root).filter(
    (file) => file.path !== 'index.json',
  );
  writeIndexReplacingInitial(
    evidence.root,
    logical.map((file) => file.path),
  );
  return {
    ...evidence,
    files: logical,
  };
}

function conversationProvenance(
  source: SourceInfo,
  evidence: ConversationEvidence,
  availability: Availability,
): Record<string, GradingInput['provenance'][string]> {
  const authentication =
    source.authentication === null
      ? null
      : source.authentication.kind === 'attempt'
        ? 'attempt-manifest'
        : 'export-manifest';
  const provenance: Record<string, GradingInput['provenance'][string]> = {
    adapter: 'conversation',
    authenticated: source.authentication !== null,
    authentication,
    evidence_index: 'evidence/index.json',
    completion: evidence.completion,
    endpoint: evidence.conversation?.endpoint ?? null,
    rubric_sha256: evidence.rubricSha256,
    availability_completion: availability.completion,
  };
  if (source.authentication?.kind === 'attempt') {
    provenance['campaign'] = source.authentication.manifest.campaign;
  }
  if (source.authentication?.kind === 'export') {
    provenance['bundle_source_host'] =
      source.authentication.manifest.source_host;
    provenance['bundle_source_results_dir'] =
      source.authentication.manifest.source_results_dir;
    provenance['bundle_run_source_path'] =
      source.authentication.entry.source_path;
  }
  return provenance;
}

function conversationInput(
  source: SourceInfo,
  evidence: ConversationEvidence,
  root: string,
  files: ReturnType<typeof inventoryFiles>,
): GradingInput {
  const availability = files.some((file) => file.path === 'availability.json')
    ? readAvailability(root)
    : conversationAvailability(
        files.map((file) => file.path),
        evidence.completion,
        evidence.limitations,
      );
  if (availability.completion !== evidence.completion) {
    throw new Error(
      'availability completion does not match the retained conversation record',
    );
  }
  const sourcePath = resolve(source.sourceRoot);
  const runId = sourcePath.split('/').at(-1) ?? sourcePath;
  const sourceRef = {
    key: sourcePath,
    path: sourcePath,
    run_id: SafeIdSchema.safeParse(runId).success ? runId : null,
    mode: 'conversation' as const,
  };
  return GradingInputSchema.parse({
    source: sourceRef,
    root,
    sha256: evidenceDigest(files),
    files,
    completion: evidence.completion,
    checks: evidence.checks,
    limitations: [...evidence.limitations],
    provenance: conversationProvenance(source, evidence, availability),
  });
}

/** Prepare the private evidence root produced by a conversation run. The
 * initial run may receive derived availability metadata before sealing; an
 * already-terminal retained source is left byte-for-byte untouched. */
export function prepareConversationInput(runDir: string): GradingInput {
  const source = authenticateRetainedSource(runDir);
  const terminal =
    source.authentication !== null ||
    lstatSync(join(source.sourceRoot, 'verdict.json'), {
      throwIfNoEntry: false,
    }) !== undefined;
  if (terminal) readTerminalVerdict(source);
  let evidence = readConversationEvidence(source);
  evidence = maybeAddInitialAvailability(evidence, terminal);
  return conversationInput(source, evidence, evidence.root, evidence.files);
}

function prepareConversationSnapshot(
  source: SourceInfo,
  evidence: ConversationEvidence,
  allocation: GradeAllocation,
): GradingInput {
  const destinationRoot = join(
    resolve(allocation.gradeDir),
    'input',
    'evidence',
  );
  // `evidence.files` is the complete source inventory admitted immediately
  // before metadata parsing. Requiring it for every source, including an
  // unauthenticated one, makes the later copy verify the same observed bytes
  // rather than silently accepting a changed checker-visible file.
  const expected = evidence.files.map((file) => ({ ...file }));
  copyRegularFiles(
    evidence.root,
    destinationRoot,
    evidence.files.map((file) => file.path),
    expected,
  );
  if (!evidence.files.some((file) => file.path === 'availability.json')) {
    writeAvailability(
      destinationRoot,
      conversationAvailability(
        evidence.files.map((file) => file.path),
        evidence.completion,
        evidence.limitations,
      ),
    );
  }
  const files = inventoryFiles(destinationRoot).filter(
    (file) => file.path !== 'index.json',
  );
  writeDerivedIndex(destinationRoot, files);
  assertLogicalEvidence(destinationRoot, files);
  return conversationInput(source, evidence, destinationRoot, files);
}

/** Prepare either a conversation evidence bundle or a terminal legacy run.
 * Legacy preparation owns the strict source/export authentication path. */
export function prepareRetainedInput(
  runPath: string,
  allocation: GradeAllocation,
): GradingInput {
  const safeAllocation = assertGradeAllocationDisjoint(runPath, allocation);
  const source = authenticateRetainedSource(runPath);
  const sourceAllocation = assertGradeAllocationDisjoint(
    source.sourceRoot,
    safeAllocation,
  );
  const verdict = readTerminalVerdict(source);
  const evidenceRoot = join(resolve(source.sourceRoot), 'evidence');
  const evidenceStat = lstatSync(evidenceRoot, { throwIfNoEntry: false });
  if (evidenceStat !== undefined) {
    if (evidenceStat.isSymbolicLink() || !evidenceStat.isDirectory()) {
      throw new Error('retained evidence root must be a real directory');
    }
    if (
      lstatSync(join(evidenceRoot, 'index.json'), { throwIfNoEntry: false }) !==
      undefined
    ) {
      const evidence = readConversationEvidence(source);
      return prepareConversationSnapshot(source, evidence, sourceAllocation);
    }
  }
  return prepareLegacyInputFromSource(source, verdict, sourceAllocation);
}

export { prepareLegacyInput } from './legacy-input.ts';
