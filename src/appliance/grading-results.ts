import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  type CheckerImplementation,
  CheckerImplementationSchema,
  type GradeRecord,
  GradeRecordSchema,
  type Recipe,
  SafeIdSchema,
} from '../contracts/grading.ts';
import { readPinnedNoFollowFile } from './credential-scope.ts';
import { assertNoFollowDirChain } from './safe-fs.ts';
import type { ApplianceGradeRequest, GradingDispatch } from './types.ts';

/** The source disposition and output identity frozen by one grade dispatch. */
interface ExpectedGrade {
  readonly sourcePath: string;
  readonly status: 'refused' | 'container';
}

export interface GradingCoverage {
  /** Every selected source has exactly one terminal, identity-bound grade. */
  readonly complete: boolean;
  /** Valid records observed under the recorded output directories. */
  readonly records: readonly GradeRecord[];
  /** Selected source paths whose terminal result has not appeared yet. */
  readonly pending: readonly string[];
  /** A malformed or unrelated output makes the job invalid, rather than done. */
  readonly error: string | null;
}

/** The subset of a frozen grade request needed to attest checker execution.
 * The complete request remains private to the grading service; this reader
 * only exposes the implementation identities that were actually selected. */
const FrozenGradeIdentitySchema = z
  .object({
    schema_version: z.literal(1),
    status: z.literal('frozen'),
    grade_id: SafeIdSchema,
    source_path: z.string().min(1),
    implementations: z.array(CheckerImplementationSchema),
  })
  .passthrough();

export type ObservedGradingChecker = CheckerImplementation;

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function sameSequence(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function expectedSelection(
  request: ApplianceGradeRequest,
  dispatch: GradingDispatch | null | undefined,
): { expected: Map<string, ExpectedGrade>; error: string | null } {
  if (dispatch === null || dispatch === undefined) {
    return { expected: new Map(), error: null };
  }

  const requested = request.run_paths.map((path) => resolve(path));
  const dispatchedRequested = dispatch.requested_run_paths.map((path) =>
    resolve(path),
  );
  const refused = dispatch.refused_run_paths.map((path) => resolve(path));
  if (!sameSequence(requested, dispatchedRequested)) {
    return {
      expected: new Map(),
      error: 'grading dispatch does not match the frozen source selection',
    };
  }
  if (!unique(refused) || refused.some((path) => !requested.includes(path))) {
    return {
      expected: new Map(),
      error: 'grading dispatch contains an unrelated or duplicate refusal',
    };
  }
  if (!unique(dispatch.container_run_paths)) {
    return {
      expected: new Map(),
      error: 'grading dispatch contains duplicate container source paths',
    };
  }

  const expected = new Map<string, ExpectedGrade>();
  for (const path of refused) {
    expected.set(path, { sourcePath: path, status: 'refused' });
  }
  const containerIndexes = new Set<number>();
  for (const containerPath of dispatch.container_run_paths) {
    // stageRetainedSources names the private source by its frozen selection
    // index. That index is the durable association between a translated path
    // and its original selected run; it avoids adding another public field to
    // the grading request/dispatch shape.
    const match = /(?:^|\/)source-(\d+)(?:\/|$)/.exec(containerPath);
    const index = match === null ? NaN : Number(match[1]);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= requested.length ||
      containerIndexes.has(index) ||
      refused.includes(requested[index] ?? '')
    ) {
      return {
        expected: new Map(),
        error: `grading dispatch has an invalid container source identity: ${containerPath}`,
      };
    }
    containerIndexes.add(index);
    const original = requested[index];
    if (original === undefined) {
      return {
        expected: new Map(),
        error: `grading dispatch has an out-of-range container source identity: ${containerPath}`,
      };
    }
    expected.set(original, { sourcePath: containerPath, status: 'container' });
  }

  if (expected.size !== requested.length) {
    return {
      expected: new Map(),
      error: 'grading dispatch does not cover every selected source',
    };
  }
  return { expected, error: null };
}

function readGradeRecord(
  root: string,
  rawDir: string,
): { readonly record: GradeRecord | null; readonly error: string | null } {
  const dir = resolve(rawDir);
  const rel = relative(resolve(root), dir);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    return {
      record: null,
      error: `grade directory escapes configured grading root: ${rawDir}`,
    };
  }
  const id = basename(dir);
  if (!SafeIdSchema.safeParse(id).success) {
    return {
      record: null,
      error: `grade directory has an unsafe identity: ${rawDir}`,
    };
  }
  try {
    if (!assertNoFollowDirChain(root, dir, 'grading output')) {
      return { record: null, error: null };
    }
    const parts = [...rel.split(sep), 'grade.json'];
    const body = readPinnedNoFollowFile(root, parts, 'grade artifact', false);
    if (body === null) return { record: null, error: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (error: unknown) {
      return {
        record: null,
        error: `grade artifact is invalid: ${rawDir}: ${text(error)}`,
      };
    }
    const grade = GradeRecordSchema.safeParse(parsed);
    if (!grade.success) {
      return {
        record: null,
        error: `grade artifact is invalid: ${rawDir}: ${grade.error.message}`,
      };
    }
    if (grade.data.grade_id !== id) {
      return {
        record: null,
        error: `grade artifact identity does not match its directory: ${grade.data.grade_id} != ${id}`,
      };
    }
    if (
      grade.data.source !== null &&
      (grade.data.source.path !== grade.data.source_path ||
        grade.data.source.key !== grade.data.source_path)
    ) {
      return {
        record: null,
        error: `grade artifact source identity does not match source_path: ${rawDir}`,
      };
    }
    return { record: grade.data, error: null };
  } catch (error: unknown) {
    return {
      record: null,
      error: `grade artifact is unreadable: ${text(error)}`,
    };
  }
}

function gradePathParts(
  root: string,
  rawDir: string,
): { readonly id: string; readonly parts: readonly string[] } {
  const dir = resolve(rawDir);
  const rel = relative(resolve(root), dir);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(
      `grade directory escapes configured grading root: ${rawDir}`,
    );
  }
  const id = basename(dir);
  if (!SafeIdSchema.safeParse(id).success) {
    throw new Error(`grade directory has an unsafe identity: ${rawDir}`);
  }
  if (!assertNoFollowDirChain(root, dir, 'grading output')) {
    throw new Error(`grade directory is missing: ${rawDir}`);
  }
  return { id, parts: [...rel.split(sep)] };
}

function normalizedCheckerFacts(
  implementations: readonly CheckerImplementation[],
  recipe: Recipe,
  evalsSha: string,
  gauntletSha: string,
): ObservedGradingChecker[] {
  if (implementations.length !== recipe.checks.length) {
    throw new Error(
      `frozen grade request has ${implementations.length} checker implementations; recipe requires ${recipe.checks.length}`,
    );
  }
  const byId = new Map<string, CheckerImplementation>();
  for (const implementation of implementations) {
    if (byId.has(implementation.check_id)) {
      throw new Error(
        `frozen grade request has duplicate checker implementation: ${implementation.check_id}`,
      );
    }
    byId.set(implementation.check_id, implementation);
  }
  return recipe.checks.map((check) => {
    const implementation = byId.get(check.id);
    if (implementation === undefined) {
      throw new Error(
        `frozen grade request is missing checker implementation: ${check.id}`,
      );
    }
    const expectedKind =
      check.checker === 'gauntlet-assess' ? 'gauntlet-assess' : 'executable';
    if (implementation.kind !== expectedKind) {
      throw new Error(
        `frozen grade request checker kind does not match recipe: ${check.id}`,
      );
    }
    if (
      implementation.kind === 'gauntlet-assess' &&
      !isAbsolute(implementation.path)
    ) {
      throw new Error(
        `frozen Gauntlet implementation does not record an absolute launcher: ${check.id}`,
      );
    }
    return {
      ...implementation,
      // The grading service records no source revision in its generic
      // implementation object. Bind the observed launcher to the managed
      // repository that supplied it here, after execution has selected it.
      source_revision:
        implementation.kind === 'gauntlet-assess' ? gauntletSha : evalsSha,
    };
  });
}

function sameCheckerFacts(
  left: readonly ObservedGradingChecker[],
  right: readonly ObservedGradingChecker[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Read the implementation identities from the frozen requests that the
 * grading service wrote in the output root. This is deliberately performed
 * through the same contained no-follow walk as grade settlement. In
 * particular, a selector string is never promoted to a launcher identity:
 * Gauntlet's canonical path, content hash, container runtime and pinned
 * Gauntlet revision all come from the request created by the execution.
 */
export function readGradingCheckerFacts(args: {
  readonly root: string;
  readonly gradeDirs: readonly string[];
  readonly recipe: Recipe;
  readonly evalsSha: string;
  readonly gauntletSha: string;
}): readonly ObservedGradingChecker[] {
  let observed: ObservedGradingChecker[] | null = null;
  for (const rawDir of args.gradeDirs) {
    const path = gradePathParts(args.root, rawDir);
    const gradeBody = readPinnedNoFollowFile(
      args.root,
      [...path.parts, 'grade.json'],
      'grade artifact',
      true,
    );
    if (gradeBody === null) {
      throw new Error(`grade artifact is missing: ${rawDir}`);
    }
    const grade = GradeRecordSchema.parse(JSON.parse(gradeBody));
    if (grade.grade_id !== path.id) {
      throw new Error(
        `grade artifact identity does not match its directory: ${grade.grade_id} != ${path.id}`,
      );
    }
    // Host refusals never selected a checker process. Their request may carry
    // partial preparation metadata, so they do not attest an implementation.
    if (grade.status === 'refused') continue;

    const requestBody = readPinnedNoFollowFile(
      args.root,
      [...path.parts, 'request.json'],
      'grade request',
      true,
    );
    if (requestBody === null) {
      throw new Error(`grade request is missing: ${rawDir}`);
    }
    const requestSha = createHash('sha256').update(requestBody).digest('hex');
    if (requestSha !== grade.request_sha256) {
      throw new Error(
        `grade request digest does not match its terminal grade: ${rawDir}`,
      );
    }
    const parsed = FrozenGradeIdentitySchema.parse(JSON.parse(requestBody));
    if (
      parsed.grade_id !== grade.grade_id ||
      parsed.source_path !== grade.source_path
    ) {
      throw new Error(
        `frozen grade request identity does not match its terminal grade: ${rawDir}`,
      );
    }
    const facts = normalizedCheckerFacts(
      parsed.implementations,
      args.recipe,
      args.evalsSha,
      args.gauntletSha,
    );
    if (observed !== null && !sameCheckerFacts(observed, facts)) {
      throw new Error(
        'grading outputs attest different checker implementations for one frozen recipe',
      );
    }
    observed = facts;
  }
  // A container can refuse every dispatched source before any checker is
  // executed. That is still a complete, readable grading outcome; provenance
  // records an empty observed-checker set rather than fabricating a selector
  // identity.
  return observed ?? [];
}

/**
 * Read one job's grade outputs through a single no-follow and exact-coverage
 * rule. This is shared by the worker, status/show/costs, and cancellation;
 * an output directory or grade record is never adopted merely because it is
 * present under the configured root.
 */
export function inspectGradingCoverage(args: {
  readonly root: string;
  readonly request: ApplianceGradeRequest;
  readonly dispatch: GradingDispatch | null | undefined;
  readonly gradeDirs: readonly string[];
}): GradingCoverage {
  const dirs = args.gradeDirs.map((path) => resolve(path));
  if (!unique(dirs)) {
    return {
      complete: false,
      records: [],
      pending: [],
      error: 'grading output contains duplicate grade directory references',
    };
  }
  const expectedResult = expectedSelection(args.request, args.dispatch);
  if (expectedResult.error !== null) {
    return {
      complete: false,
      records: [],
      pending: [],
      error: expectedResult.error,
    };
  }
  if (args.dispatch !== null && args.dispatch !== undefined) {
    const dispatchedDirs = args.dispatch.grade_dirs.map((path) =>
      resolve(path),
    );
    if (!unique(dispatchedDirs) || !sameSequence(dispatchedDirs, dirs)) {
      return {
        complete: false,
        records: [],
        pending: [],
        error: 'grading dispatch grade directories do not match job artifacts',
      };
    }
  }
  if (dirs.length === 0) {
    // stageRetainedSources publishes the immutable dispatch before the
    // container has a chance to publish its first grade directory. A valid
    // dispatched source is therefore pending, rather than an unreadable
    // artifact. Any malformed source selection was rejected above.
    return {
      complete: false,
      records: [],
      pending: [...expectedResult.expected.keys()],
      error: null,
    };
  }
  if (!existsSync(resolve(args.root))) {
    return {
      complete: false,
      records: [],
      pending: [...expectedResult.expected.keys()],
      error: null,
    };
  }
  const records: GradeRecord[] = [];
  const seenSources = new Set<string>();
  let error: string | null = null;
  for (const dir of dirs) {
    const result = readGradeRecord(args.root, dir);
    if (result.error !== null) {
      error ??= result.error;
      continue;
    }
    if (result.record === null) continue;
    const record = result.record;
    const expected = [...expectedResult.expected.values()].find(
      (candidate) => candidate.sourcePath === record.source_path,
    );
    if (expected === undefined) {
      error ??= `grade artifact has an unrelated source identity: ${record.source_path}`;
      continue;
    }
    if (expected.status === 'refused' && record.status !== 'refused') {
      error ??= `grade artifact for refused source is not a refusal: ${record.source_path}`;
      continue;
    }
    // Host preparation and inner grading are separate refusal boundaries. A
    // dispatched source may still publish a terminal refusal from the
    // ordinary container service (for example, a mirror/freeze failure), and
    // that identity-bound refusal is a complete result with aggregate exit 2.
    // Only a completed grade for a host-refused source is contradictory.
    if (seenSources.has(record.source_path)) {
      error ??= `grading outputs contain duplicate source identity: ${record.source_path}`;
      continue;
    }
    seenSources.add(record.source_path);
    records.push(record);
  }
  const pending = [...expectedResult.expected.values()]
    .filter((candidate) => !seenSources.has(candidate.sourcePath))
    .map((candidate) => candidate.sourcePath);
  return {
    complete:
      error === null &&
      expectedResult.expected.size > 0 &&
      pending.length === 0 &&
      records.length === expectedResult.expected.size,
    records,
    pending,
    error,
  };
}
