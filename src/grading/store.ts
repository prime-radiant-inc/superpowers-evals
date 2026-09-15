import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { createDurableMarker } from '../campaign/journal.ts';
import { sha256Hex } from '../contracts/campaign/digest.ts';
import {
  type CheckerImplementation,
  type Connection,
  type GradeAllocation,
  GradeAllocationSchema,
  type GradeRecord,
  GradeRecordSchema,
  type GradingInput,
  type PreparedGrade,
  PreparedGradeSchema,
  type Recipe,
  type Rubric,
  SafeIdSchema,
  type SourceRef,
} from '../contracts/grading.ts';
import { readRegularFile } from './files.ts';

const REQUEST_NAME = 'request.json';
const TERMINAL_NAME = 'grade.json';

const AllocationPlaceholderSchema = z
  .object({
    schema_version: z.literal(1),
    status: z.literal('allocated'),
    grade_id: SafeIdSchema,
    source_path: z.string().min(1),
  })
  .strict();

type FrozenRequest = {
  schema_version: 1;
  status: 'frozen';
  grade_id: string;
  source_path: string;
  source: PreparedGrade['input']['source'];
  evidence: {
    completion: PreparedGrade['input']['completion'];
    sha256: string;
    files: PreparedGrade['input']['files'];
    checks: PreparedGrade['input']['checks'];
    limitations: PreparedGrade['input']['limitations'];
    provenance: PreparedGrade['input']['provenance'];
  };
  rubric: PreparedGrade['rubric'];
  recipe: PreparedGrade['recipe'];
  recipe_path: string | null;
  recipe_bytes: string;
  implementations: PreparedGrade['implementations'];
  connections: PreparedGrade['connections'];
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertRealDirectory(path: string, label: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a real directory: ${path}`);
  }
}

function canonicalPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    const existing = lstatSync(current, { throwIfNoEntry: false });
    if (existing !== undefined) {
      try {
        return join(realpathSync(current), ...suffix);
      } catch {
        return join(current, ...suffix);
      }
    }
    const parent = dirname(current);
    if (parent === current) return join(current, ...suffix);
    suffix.unshift(basename(current));
    current = parent;
  }
}

function pathContains(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

function assertDisjointPaths(sourcePath: string, outputPath: string): void {
  const source = canonicalPath(sourcePath);
  const output = canonicalPath(outputPath);
  if (pathContains(source, output) || pathContains(output, source)) {
    throw new Error(
      `grade storage overlaps retained source: ${sourcePath} and ${outputPath}`,
    );
  }
}

function assertContainedDirectory(
  root: string,
  parts: readonly string[],
  label: string,
): string {
  assertRealDirectory(root, label);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`${label} must be a real directory: ${current}`);
    }
  }
  return current;
}

function ensureDirectory(path: string, label: string): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing === undefined) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  assertRealDirectory(path, label);
  chmodSync(path, 0o700);
}

function allocationFromValue(allocation: GradeAllocation): GradeAllocation {
  const parsed = GradeAllocationSchema.parse(allocation);
  SafeIdSchema.parse(parsed.gradeId);
  if (basename(resolve(parsed.gradeDir)) !== parsed.gradeId) {
    throw new Error('grade allocation directory must be named by its grade ID');
  }
  const normalized = {
    ...parsed,
    gradeDir: resolve(parsed.gradeDir),
    sourcePath: resolve(parsed.sourcePath),
  };
  return normalized;
}

function readStorageFile(path: string): string {
  return readRegularFile(dirname(path), basename(path)).toString('utf8');
}

function requestDigest(body: string | Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

function requestPath(allocation: GradeAllocation): string {
  return join(allocation.gradeDir, REQUEST_NAME);
}

function terminalPath(allocation: GradeAllocation): string {
  return join(allocation.gradeDir, TERMINAL_NAME);
}

function placeholderBody(allocation: GradeAllocation): string {
  return `${JSON.stringify(
    {
      schema_version: 1,
      status: 'allocated',
      grade_id: allocation.gradeId,
      source_path: allocation.sourcePath,
    },
    null,
    2,
  )}\n`;
}

function allocateGradeDirectory(
  gradesRoot: string,
  sourcePath: string,
  allowSourceOverlap: boolean,
): GradeAllocation {
  const root = resolve(gradesRoot);
  const source = resolve(sourcePath);
  if (!allowSourceOverlap) assertDisjointPaths(source, root);
  ensureDirectory(root, 'grades root');

  for (let attempt = 0; attempt < 16; attempt += 1) {
    const gradeId = randomUUID();
    const gradeDir = join(root, gradeId);
    try {
      mkdirSync(gradeDir, { mode: 0o700 });
      chmodSync(gradeDir, 0o700);
      const allocation = { gradeId, gradeDir, sourcePath: source };
      createDurableMarker(requestPath(allocation), placeholderBody(allocation));
      return allocation;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw new Error(
        `cannot allocate grade ${gradeId}: ${errorMessage(error)}`,
      );
    }
  }
  throw new Error('cannot allocate a unique grade directory after retries');
}

/** Allocate an append-only UUID directory and leave a durable placeholder so
 * a crash before preparation remains discoverable and cannot be reused. */
export function allocateGrade(
  gradesRoot: string,
  sourcePath: string,
): GradeAllocation {
  return allocateGradeDirectory(gradesRoot, sourcePath, false);
}

/**
 * Check an output root against every selected source before any allocation
 * creates a directory or request marker. The retained allocator repeats this
 * guard for each individual source; this batch-level check closes the case
 * where an earlier allocation would otherwise mutate a later selected source.
 */
export function assertGradeOutputDisjoint(
  gradesRoot: string,
  sourcePaths: readonly string[],
): void {
  const output = resolve(gradesRoot);
  for (const sourcePath of sourcePaths) {
    assertDisjointPaths(resolve(sourcePath), output);
  }
}

/** Allocate the private initial-run grading directory before the run publishes
 * its terminal verdict or attempt manifest. This is the only path allowed to
 * place grading storage below a retained run. */
export function allocateInitialGrade(runDir: string): GradeAllocation {
  const root = resolve(runDir);
  assertRealDirectory(root, 'initial run');
  for (const terminal of ['verdict.json', 'manifest.json']) {
    if (
      lstatSync(join(root, terminal), { throwIfNoEntry: false }) !== undefined
    ) {
      throw new Error(
        `cannot allocate initial grade after terminal ${terminal}`,
      );
    }
  }
  return allocateGradeDirectory(join(root, 'grading'), root, true);
}

/** Revalidate an externally supplied allocation before any retained adapter
 * reads or creates a snapshot. */
export function assertGradeAllocationDisjoint(
  sourcePath: string,
  rawAllocation: GradeAllocation,
): GradeAllocation {
  const allocation = allocationFromValue(rawAllocation);
  assertDisjointPaths(resolve(sourcePath), allocation.gradeDir);
  return allocation;
}

function frozenRequest(prepared: PreparedGrade): FrozenRequest {
  return {
    schema_version: 1,
    status: 'frozen',
    grade_id: prepared.allocation.gradeId,
    source_path: prepared.allocation.sourcePath,
    source: prepared.input.source,
    evidence: {
      completion: prepared.input.completion,
      sha256: prepared.input.sha256,
      files: prepared.input.files,
      checks: prepared.input.checks,
      limitations: prepared.input.limitations,
      provenance: prepared.input.provenance,
    },
    rubric: prepared.rubric,
    recipe: prepared.recipe,
    recipe_path: prepared.recipePath,
    recipe_bytes: prepared.recipeBytes,
    implementations: prepared.implementations,
    connections: prepared.connections,
  };
}

/** Freeze the complete non-secret request exactly once before checker work. */
export function freezeRequest(prepared: PreparedGrade): string {
  const parsed = PreparedGradeSchema.parse(prepared);
  const allocation = allocationFromValue(parsed.allocation);
  assertRealDirectory(allocation.gradeDir, 'grade directory');
  if (
    lstatSync(terminalPath(allocation), { throwIfNoEntry: false }) !== undefined
  ) {
    throw new Error('cannot freeze request after terminal grade publication');
  }
  const normalizedPrepared: PreparedGrade = { ...parsed, allocation };

  const path = requestPath(allocation);
  const current = readStorageFile(path);
  try {
    const currentValue = JSON.parse(current) as { status?: unknown };
    if (currentValue.status === 'frozen') {
      throw new Error('request is already frozen');
    }
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message === 'request is already frozen'
    ) {
      throw error;
    }
  }
  let placeholder: z.infer<typeof AllocationPlaceholderSchema>;
  try {
    placeholder = AllocationPlaceholderSchema.parse(JSON.parse(current));
  } catch (error: unknown) {
    throw new Error(
      `request is not an allocation placeholder: ${errorMessage(error)}`,
    );
  }
  if (
    placeholder.grade_id !== allocation.gradeId ||
    placeholder.source_path !== allocation.sourcePath
  ) {
    throw new Error('allocation placeholder does not match grade allocation');
  }

  const request = frozenRequest(normalizedPrepared);
  const requestBody = `${JSON.stringify(request, null, 2)}\n`;
  // These files are part of the frozen request and are retained beside it for
  // human inspection. They are published exclusively before request.json is
  // replaced, so a partial freeze can never be mistaken for a complete one.
  createDurableMarker(
    join(allocation.gradeDir, 'recipe.yaml'),
    parsed.recipeBytes,
  );
  createDurableMarker(
    join(allocation.gradeDir, 'rubric.md'),
    parsed.rubric.raw,
  );

  const stage = join(
    allocation.gradeDir,
    `.request.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    createDurableMarker(stage, requestBody);
    // The request path is still the allocation placeholder at this point.
    // Rechecking immediately before rename prevents a completed request from
    // being replaced by a stale preparation in ordinary concurrent use.
    const latest = readStorageFile(path);
    const latestPlaceholder = AllocationPlaceholderSchema.safeParse(
      JSON.parse(latest),
    );
    if (!latestPlaceholder.success) {
      throw new Error('request is no longer an allocation placeholder');
    }
    // `rename` is deliberately restricted to this one placeholder transition;
    // all terminal publication uses createDurableMarker's exclusive link.
    renameSync(stage, path);
    const digest = requestDigest(requestBody);
    return digest;
  } catch (error: unknown) {
    try {
      unlinkSync(stage);
    } catch {
      // A successful rename leaves no stage. Preserve the first failure.
    }
    throw error;
  }
}

type RefusedRequestOptions = {
  error: string;
  source?: SourceRef | null;
  input?: GradingInput | null;
  rubric?: Rubric | null;
  recipe?: Recipe | null;
  recipePath?: string | null;
  recipeBytes?: string;
  implementations?: CheckerImplementation[];
  connections?: Record<string, Connection | null>;
};

/**
 * Freeze a refusal when preparation could not produce a complete
 * PreparedGrade. This keeps an allocated invocation discoverable while
 * preserving the distinction between a source whose identity was admitted
 * and one that could not be read at all.
 */
export function freezeRefusedRequest(
  rawAllocation: GradeAllocation,
  options: RefusedRequestOptions,
): string {
  const allocation = allocationFromValue(rawAllocation);
  assertRealDirectory(allocation.gradeDir, 'grade directory');
  const path = requestPath(allocation);
  const current = readStorageFile(path);
  let placeholder: z.infer<typeof AllocationPlaceholderSchema>;
  try {
    placeholder = AllocationPlaceholderSchema.parse(JSON.parse(current));
  } catch (error: unknown) {
    throw new Error(
      `request is not an allocation placeholder: ${errorMessage(error)}`,
    );
  }
  if (
    placeholder.grade_id !== allocation.gradeId ||
    placeholder.source_path !== allocation.sourcePath
  ) {
    throw new Error('allocation placeholder does not match grade allocation');
  }

  const input = options.input ?? null;
  const request = {
    schema_version: 1 as const,
    status: 'frozen' as const,
    grade_id: allocation.gradeId,
    source_path: allocation.sourcePath,
    source: options.source ?? input?.source ?? null,
    evidence: input
      ? {
          completion: input.completion,
          sha256: input.sha256,
          files: input.files,
          checks: input.checks,
          limitations: input.limitations,
          provenance: input.provenance,
        }
      : {
          completion: 'unknown' as const,
          sha256: requestDigest(''),
          files: [],
          checks: [],
          limitations: [options.error],
          provenance: {},
        },
    rubric: options.rubric ?? null,
    recipe: options.recipe ?? null,
    recipe_path: options.recipePath ?? null,
    recipe_bytes: options.recipeBytes ?? '',
    implementations: options.implementations ?? [],
    connections: options.connections ?? {},
    error: options.error,
  };
  const body = `${JSON.stringify(request, null, 2)}\n`;
  if (
    typeof options.recipeBytes === 'string' &&
    options.recipeBytes.length > 0
  ) {
    createDurableMarker(
      join(allocation.gradeDir, 'recipe.yaml'),
      options.recipeBytes,
    );
  }
  if (options.rubric !== undefined && options.rubric !== null) {
    createDurableMarker(
      join(allocation.gradeDir, 'rubric.md'),
      options.rubric.raw,
    );
  }
  const stage = join(
    allocation.gradeDir,
    `.request.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    createDurableMarker(stage, body);
    const latest = readStorageFile(path);
    const latestPlaceholder = AllocationPlaceholderSchema.safeParse(
      JSON.parse(latest),
    );
    if (!latestPlaceholder.success) {
      throw new Error('request is no longer an allocation placeholder');
    }
    renameSync(stage, path);
    return requestDigest(body);
  } catch (error: unknown) {
    try {
      unlinkSync(stage);
    } catch {
      // Preserve the first failure; an already-renamed stage is complete.
    }
    throw error;
  }
}

function ensureRequestDigest(
  allocation: GradeAllocation,
  expected: string,
): string {
  const body = readStorageFile(requestPath(allocation));
  const actual = requestDigest(body);
  if (actual !== expected) {
    throw new Error('grade request digest does not match request.json');
  }
  return body;
}

function assertGradeArtifacts(
  allocation: GradeAllocation,
  grade: GradeRecord,
): void {
  for (const execution of grade.checks) {
    if (execution.artifacts.length === 0) continue;
    const root = assertContainedDirectory(
      allocation.gradeDir,
      ['checks', execution.check_id, 'artifacts'],
      'checker artifacts',
    );
    for (const artifact of execution.artifacts) {
      let bytes: Buffer;
      try {
        bytes = readRegularFile(root, artifact.path);
      } catch (error: unknown) {
        throw new Error(
          `checker artifact is missing or not regular: ${artifact.path}: ${errorMessage(error)}`,
        );
      }
      if (
        bytes.length !== artifact.size ||
        requestDigest(bytes) !== artifact.sha256
      ) {
        throw new Error(`checker artifact digest mismatch: ${artifact.path}`);
      }
    }
  }
}

/** Write the caller's rendering first, then exclusively publish terminal JSON. */
export function publishGrade(
  rawAllocation: GradeAllocation,
  rawGrade: GradeRecord,
  markdown: string,
): void {
  const allocation = allocationFromValue(rawAllocation);
  const grade = GradeRecordSchema.parse(rawGrade);
  assertRealDirectory(allocation.gradeDir, 'grade directory');
  if (grade.grade_id !== allocation.gradeId) {
    throw new Error('grade record ID does not match allocation');
  }
  if (resolve(grade.source_path) !== allocation.sourcePath) {
    throw new Error('grade record source path does not match allocation');
  }
  if (
    lstatSync(terminalPath(allocation), { throwIfNoEntry: false }) !== undefined
  ) {
    throw new Error('grade already has a terminal record');
  }
  ensureRequestDigest(allocation, grade.request_sha256);
  assertGradeArtifacts(allocation, grade);

  if (typeof markdown !== 'string') {
    throw new Error('grade Markdown must be a string');
  }
  createDurableMarker(join(allocation.gradeDir, 'grade.md'), markdown);
  const body = `${JSON.stringify(grade, null, 2)}\n`;
  createDurableMarker(terminalPath(allocation), body);
}

export function readGradeRequest(allocation: GradeAllocation): unknown {
  const parsed = allocationFromValue(allocation);
  return JSON.parse(readStorageFile(requestPath(parsed))) as unknown;
}

export function requestSha256(allocation: GradeAllocation): string {
  const parsed = allocationFromValue(allocation);
  return sha256Hex(readStorageFile(requestPath(parsed)));
}
