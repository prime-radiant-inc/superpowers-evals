import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { createDurableMarker } from '../campaign/journal.ts';
import { jcsCanonicalize } from '../contracts/campaign/digest.ts';
import {
  type ConversationRecord,
  ConversationRecordSchema,
  EvidenceIndexSchema,
} from '../contracts/conversation.ts';
import {
  type CheckRecord,
  type EvidenceFile,
  EvidenceFileSchema,
  type GradeAllocation,
  type GradingInput,
  GradingInputSchema,
  RelativePathSchema,
  SafeIdSchema,
  Sha256Schema,
} from '../contracts/grading.ts';
import { CheckRecordSchema } from '../contracts/verdict.ts';
import {
  BundleEntrySchema,
  BundleManifestSchema,
} from '../export-runs/manifest.ts';
import { AttemptManifestSchema } from '../runner/manifest.ts';
import {
  type Availability,
  type AvailabilityEntry,
  assertLogicalEvidence,
  copyRegularFiles,
  evidenceDigest,
  inventoryFiles,
  readAvailability,
  readPinnedRegularFile,
  writeAvailability,
  writeDerivedIndex,
} from './files.ts';
import {
  assertRetainedSourceIdentity,
  authenticateRetainedSource,
  isAllowlistedRawSessionPath,
  legacySelectionSourceFiles,
  prepareLegacyInputFromSource,
  readAuthenticatedSourceFile,
  readTerminalVerdict,
  type SourceAuthentication,
  type SourceFileIdentity,
  type SourceInfo,
  selectLegacySource,
} from './legacy-input.ts';
import { parseRubric } from './rubric.ts';
import { assertGradeAllocationDisjoint } from './store.ts';

export const RETAINED_SOURCE_CONTEXT_PATH =
  '.quorum-retained-source-context.json';

export const RetainedSourceContextBindingSchema = z
  .object({
    path: z.literal(RETAINED_SOURCE_CONTEXT_PATH),
    sha256: Sha256Schema,
  })
  .strict();
export type RetainedSourceContextBinding = z.infer<
  typeof RetainedSourceContextBindingSchema
>;

const StagedAuthenticationSchema = z.union([
  z
    .object({
      kind: z.literal('attempt'),
      manifest: AttemptManifestSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('export'),
      manifest: BundleManifestSchema,
      entry: BundleEntrySchema,
    })
    .strict(),
  z.null(),
]);

const StagedSelectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('conversation') }).strict(),
  z
    .object({
      mode: z.literal('legacy'),
      omitted_credential_paths: z.array(RelativePathSchema).readonly(),
    })
    .strict(),
]);

const RetainedSourceContextSchema = z
  .object({
    schema_version: z.literal(1),
    kind: z.literal('retained-source-projection'),
    identity_root: z
      .string()
      .min(1)
      .refine(
        (path) =>
          isAbsolute(path) && !path.includes('\0') && resolve(path) === path,
        'identity root must be a normalized absolute path',
      ),
    authentication: StagedAuthenticationSchema,
    authenticated_files: z.array(EvidenceFileSchema).readonly().nullable(),
    projected_files: z.array(EvidenceFileSchema).readonly(),
    selection: StagedSelectionSchema,
  })
  .strict();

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

function sortedFiles(files: readonly EvidenceFile[]): EvidenceFile[] {
  return files
    .map((file) => ({ ...file }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function assertSortedUniqueFiles(
  files: readonly EvidenceFile[],
  label: string,
): void {
  const sorted = sortedFiles(files);
  if (
    new Set(files.map((file) => file.path)).size !== files.length ||
    jcsCanonicalize(files) !== jcsCanonicalize(sorted)
  ) {
    throw new Error(`${label} must be sorted with unique paths`);
  }
}

function fileIdentity(path: string, bytes: Buffer): SourceFileIdentity {
  return {
    path,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function sameFileIdentity(
  left: SourceFileIdentity,
  right: SourceFileIdentity,
): boolean {
  return (
    left.path === right.path &&
    left.size === right.size &&
    left.sha256 === right.sha256
  );
}

function sourceFileIdentity(
  source: SourceInfo,
  path: string,
): SourceFileIdentity {
  return fileIdentity(path, readAuthenticatedSourceFile(source, path));
}

function authenticationFromContext(
  context: z.infer<typeof RetainedSourceContextSchema>,
): {
  authentication: SourceAuthentication;
  authenticatedFiles: ReadonlyMap<string, SourceFileIdentity> | null;
} {
  assertSortedUniqueFiles(context.projected_files, 'projected source files');
  if (context.authentication === null) {
    if (context.authenticated_files !== null) {
      throw new Error(
        'retained source context has authenticated files without authentication',
      );
    }
    return { authentication: null, authenticatedFiles: null };
  }
  if (context.authenticated_files === null) {
    throw new Error(
      'retained source context is missing authenticated file identities',
    );
  }
  assertSortedUniqueFiles(
    context.authenticated_files,
    'authenticated source files',
  );

  const authentication = context.authentication;
  if (authentication.kind === 'attempt') {
    const expected = sortedFiles(authentication.manifest.files);
    if (
      jcsCanonicalize(expected) !== jcsCanonicalize(context.authenticated_files)
    ) {
      throw new Error(
        'retained source context does not match its attempt manifest',
      );
    }
  } else {
    const matchingEntry = authentication.manifest.entries.find(
      (entry) => entry.run_id === authentication.entry.run_id,
    );
    if (
      matchingEntry === undefined ||
      jcsCanonicalize(matchingEntry) !== jcsCanonicalize(authentication.entry)
    ) {
      throw new Error(
        'retained source context export entry is not in its bundle manifest',
      );
    }
    const expected = authentication.entry.files;
    if (
      Object.keys(expected).length !== context.authenticated_files.length ||
      context.authenticated_files.some(
        (file) => expected[file.path] !== file.sha256,
      )
    ) {
      throw new Error(
        'retained source context does not match its export manifest',
      );
    }
  }

  const authenticatedFiles = new Map(
    context.authenticated_files.map((file) => [file.path, { ...file }]),
  );
  for (const file of context.projected_files) {
    const authenticated = authenticatedFiles.get(file.path);
    if (authenticated !== undefined) {
      if (!sameFileIdentity(authenticated, file)) {
        throw new Error(
          `retained source projection changed authenticated bytes for ${file.path}`,
        );
      }
      continue;
    }
    if (
      authentication.kind !== 'attempt' ||
      !isAllowlistedRawSessionPath(file.path)
    ) {
      throw new Error(
        `retained source projection includes unauthenticated path ${file.path}`,
      );
    }
  }
  return {
    authentication,
    authenticatedFiles,
  };
}

/** Open a private retained-source projection only when its fixed marker is
 * explicitly bound by the supervisor's expected SHA-256. A marker found in
 * an ordinary retained source is ignored by the normal authentication path. */
export function authenticateRetainedInputSource(
  runPath: string,
  expectedContext?: RetainedSourceContextBinding,
): SourceInfo {
  if (expectedContext === undefined) return authenticateRetainedSource(runPath);
  const expected = RetainedSourceContextBindingSchema.parse(expectedContext);
  const sourceRoot = resolve(runPath);
  realDirectory(sourceRoot, 'retained source projection');
  const bytes = readPinnedRegularFile(sourceRoot, expected.path);
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== expected.sha256) {
    throw new Error('retained source context hash mismatch');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error: unknown) {
    throw new Error(
      `retained source context is not JSON: ${errorMessage(error)}`,
    );
  }
  let context: z.infer<typeof RetainedSourceContextSchema>;
  try {
    context = RetainedSourceContextSchema.parse(parsed);
  } catch (error: unknown) {
    throw new Error(
      `retained source context is invalid: ${errorMessage(error)}`,
    );
  }
  const actualProjection = inventoryFiles(sourceRoot).filter(
    (file) => file.path !== RETAINED_SOURCE_CONTEXT_PATH,
  );
  assertSortedUniqueFiles(context.projected_files, 'projected source files');
  if (
    jcsCanonicalize(actualProjection) !==
    jcsCanonicalize(context.projected_files)
  ) {
    throw new Error('retained source projection inventory mismatch');
  }
  const authenticated = authenticationFromContext(context);
  return {
    sourceRoot,
    identityRoot: context.identity_root,
    authentication: authenticated.authentication,
    authenticatedFiles: authenticated.authenticatedFiles,
    stagedSelection:
      context.selection.mode === 'conversation'
        ? { mode: 'conversation' }
        : {
            mode: 'legacy',
            omittedCredentialPaths: [
              ...context.selection.omitted_credential_paths,
            ],
          },
  };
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
  sourceFiles: ReturnType<typeof inventoryFiles>;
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
    sourceFiles: all,
    files: logical,
    conversation,
    checks,
    completion,
    limitations,
    rubricSha256,
  };
}

function hasConversationEvidence(source: SourceInfo): boolean {
  const evidenceRoot = join(resolve(source.sourceRoot), 'evidence');
  const evidenceStat = lstatSync(evidenceRoot, { throwIfNoEntry: false });
  if (evidenceStat === undefined) return false;
  if (evidenceStat.isSymbolicLink() || !evidenceStat.isDirectory()) {
    throw new Error('retained evidence root must be a real directory');
  }
  return (
    lstatSync(join(evidenceRoot, 'index.json'), { throwIfNoEntry: false }) !==
    undefined
  );
}

function pathContains(parent: string, candidate: string): boolean {
  const delta = relative(parent, candidate);
  return (
    delta === '' ||
    (delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta))
  );
}

export type RetainedSourceProjection = {
  readonly sourceRoot: string;
  readonly identityRoot: string;
  readonly context: RetainedSourceContextBinding;
};

/** Copy only raw source bytes admitted by the common retained-input adapter.
 * The marker preserves the already-verified original authentication and the
 * omission facts needed to reproduce an identical logical snapshot. */
export function stageRetainedSourceProjection(
  runPath: string,
  destinationRoot: string,
): RetainedSourceProjection {
  const source = authenticateRetainedSource(runPath);
  const target = resolve(destinationRoot);
  if (
    pathContains(source.sourceRoot, target) ||
    pathContains(target, source.sourceRoot)
  ) {
    throw new Error('retained source projection must be disjoint from source');
  }
  const verdict = readTerminalVerdict(source);
  assertRetainedSourceIdentity(source, verdict);

  const admitted = new Map<string, SourceFileIdentity>();
  const addFile = (file: SourceFileIdentity): void => {
    const prior = admitted.get(file.path);
    if (prior !== undefined && !sameFileIdentity(prior, file)) {
      throw new Error(`retained source changed while admitting ${file.path}`);
    }
    admitted.set(file.path, file);
  };
  addFile(sourceFileIdentity(source, 'verdict.json'));

  let selection: z.infer<typeof StagedSelectionSchema>;
  if (hasConversationEvidence(source)) {
    const evidence = readConversationEvidence(source);
    for (const file of evidence.sourceFiles) {
      addFile(sourceFileIdentity(source, `evidence/${file.path}`));
    }
    if (evidence.rubricSha256 !== null) {
      addFile(sourceFileIdentity(source, 'conversation-input/rubric.md'));
    }
    selection = { mode: 'conversation' };
  } else {
    const legacy = selectLegacySource(source);
    for (const file of legacySelectionSourceFiles(source, legacy)) {
      addFile(file);
    }
    selection = {
      mode: 'legacy',
      omitted_credential_paths: sortedUnique(legacy.omittedCredentialPaths),
    };
  }

  const expected = sortedFiles([...admitted.values()]);
  const projected = copyRegularFiles(
    source.sourceRoot,
    target,
    expected.map((file) => file.path),
    expected,
  );
  const context = RetainedSourceContextSchema.parse({
    schema_version: 1,
    kind: 'retained-source-projection',
    identity_root: resolve(source.identityRoot),
    authentication: source.authentication,
    authenticated_files:
      source.authenticatedFiles === null
        ? null
        : sortedFiles([...source.authenticatedFiles.values()]),
    projected_files: projected,
    selection,
  });
  const body = `${JSON.stringify(context, null, 2)}\n`;
  createDurableMarker(join(target, RETAINED_SOURCE_CONTEXT_PATH), body);
  return {
    sourceRoot: target,
    identityRoot: context.identity_root,
    context: {
      path: RETAINED_SOURCE_CONTEXT_PATH,
      sha256: createHash('sha256').update(body).digest('hex'),
    },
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
  const sourcePath = resolve(source.identityRoot);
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
  if (terminal) {
    const verdict = readTerminalVerdict(source);
    assertRetainedSourceIdentity(source, verdict);
  }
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
  expectedContext?: RetainedSourceContextBinding,
): GradingInput {
  const safeAllocation = assertGradeAllocationDisjoint(runPath, allocation);
  const source = authenticateRetainedInputSource(runPath, expectedContext);
  const sourceAllocation = assertGradeAllocationDisjoint(
    source.sourceRoot,
    safeAllocation,
  );
  const verdict = readTerminalVerdict(source);
  assertRetainedSourceIdentity(source, verdict);
  if (hasConversationEvidence(source)) {
    if (source.stagedSelection?.mode === 'legacy') {
      throw new Error('staged retained source mode changed during preparation');
    }
    const evidence = readConversationEvidence(source);
    return prepareConversationSnapshot(source, evidence, sourceAllocation);
  }
  return prepareLegacyInputFromSource(source, verdict, sourceAllocation);
}

export { prepareLegacyInput } from './legacy-input.ts';
