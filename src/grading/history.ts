import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  type GradeRecord,
  GradeRecordSchema,
  type Json,
} from '../contracts/grading.ts';
import { prepareRetainedInput } from './input.ts';

export type GradeHistoryEntry = {
  gradeDir: string;
  request: Record<string, Json>;
  grade: GradeRecord | null;
  state: 'terminal' | 'incomplete';
};

function regular(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() === true && !stat.isSymbolicLink();
}

function directory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isDirectory() === true && !stat.isSymbolicLink();
}

function jsonRecord(path: string): Record<string, Json> | null {
  if (!regular(path)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, Json>;
  } catch {
    return null;
  }
}

function stringValue(value: Json | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

type SourceFact = {
  path: string;
  mode: 'conversation' | 'legacy';
  evidenceDigest: string;
};

function requestSourceMode(
  request: Record<string, Json>,
): 'conversation' | 'legacy' | null {
  const source = request['source'];
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return null;
  }
  const mode = (source as Record<string, Json>)['mode'];
  return mode === 'conversation' || mode === 'legacy' ? mode : null;
}

function requestEvidenceDigest(request: Record<string, Json>): string | null {
  const evidence = request['evidence'];
  if (
    evidence === null ||
    typeof evidence !== 'object' ||
    Array.isArray(evidence)
  ) {
    return null;
  }
  return stringValue((evidence as Record<string, Json>)['sha256']);
}

function matchesSourceFact(
  request: Record<string, Json>,
  fact: SourceFact,
): boolean {
  if (requestSourceMode(request) !== fact.mode) return false;
  return requestEvidenceDigest(request) === fact.evidenceDigest;
}

function currentSourceFact(runPath: string): SourceFact | null {
  let scratch: string | null = null;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'quorum-grade-history-'));
    const input = prepareRetainedInput(runPath, {
      gradeId: basename(scratch),
      gradeDir: scratch,
      sourcePath: resolve(runPath),
    });
    return {
      path: canonical(input.source.path),
      mode: input.source.mode,
      evidenceDigest: input.sha256,
    };
  } catch {
    return null;
  } finally {
    if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  }
}

function sourceMatches(
  request: Record<string, Json>,
  runPath: string,
  fact: SourceFact | null,
  incomplete: boolean,
): boolean {
  const recordedPath = stringValue(request['source_path']);
  if (recordedPath === null) return false;
  if (canonical(recordedPath) === canonical(runPath)) {
    // A frozen request can exist before the initial run publishes a terminal
    // verdict, so no authenticated source fact may be derivable yet. Keep the
    // exact-locator allocation visible as incomplete without treating it as a
    // terminal source identity.
    if (incomplete) return true;
    // Allocation placeholders and refused requests may carry no admitted
    // source object. Their exact source path is enough for discovery, while
    // terminal grades with source facts still require content authentication.
    if (requestSourceMode(request) === null) return true;
    return fact !== null && matchesSourceFact(request, fact);
  }
  // An initial grade can be moved together with its run after it recorded its
  // private source locator. Permit the stable content identity only once the
  // old locator has disappeared; two live unauthenticated directories with
  // the same basename must never merge by name or by coincidental bytes.
  if (lstatSync(recordedPath, { throwIfNoEntry: false }) !== undefined)
    return false;
  if (fact === null || requestSourceMode(request) === null) {
    return false;
  }
  return matchesSourceFact(request, fact);
}

function gradeFor(
  gradeDir: string,
  request: Record<string, Json>,
): GradeRecord | null {
  if (stringValue(request['grade_id']) !== basename(resolve(gradeDir))) {
    return null;
  }
  const path = join(gradeDir, 'grade.json');
  if (!regular(path)) return null;
  const raw = jsonRecord(path);
  if (raw === null) return null;
  const parsed = GradeRecordSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (
    parsed.data.grade_id !== stringValue(request['grade_id']) ||
    parsed.data.source_path !== stringValue(request['source_path'])
  ) {
    return null;
  }
  const requestBody = readFileSync(join(gradeDir, 'request.json'), 'utf8');
  if (sha256(requestBody) !== parsed.data.request_sha256) return null;
  return parsed.data;
}

function childGradeDirs(root: string): string[] {
  if (!directory(root)) return [];
  const dirs: string[] = [];
  for (const name of readdirSync(root)) {
    const candidate = join(root, name);
    if (directory(candidate) && regular(join(candidate, 'request.json'))) {
      dirs.push(candidate);
    }
  }
  return dirs;
}

function dedupeRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of roots) {
    if (!directory(root)) continue;
    const key = canonical(root);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(root);
  }
  return out;
}

/** Read initial private grades and ordinary regrades for one retained source. */
export function listGradeHistory(
  runPath: string,
  gradesRoot: string,
): GradeHistoryEntry[] {
  const selectedPath = resolve(runPath);
  const initialRoot = join(selectedPath, 'grading');
  const roots = dedupeRoots([initialRoot, resolve(gradesRoot)]);
  const fact = currentSourceFact(selectedPath);
  const entries: GradeHistoryEntry[] = [];
  const seenDirs = new Set<string>();
  for (const root of roots) {
    for (const gradeDir of childGradeDirs(root)) {
      const key = canonical(gradeDir);
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      const request = jsonRecord(join(gradeDir, 'request.json'));
      if (request === null) continue;
      const grade = gradeFor(gradeDir, request);
      if (!sourceMatches(request, selectedPath, fact, grade === null)) continue;
      entries.push({
        gradeDir: resolve(gradeDir),
        request,
        grade,
        state: grade === null ? 'incomplete' : 'terminal',
      });
    }
  }
  entries.sort((left, right) => {
    const leftTime = left.grade?.created_at ?? '';
    const rightTime = right.grade?.created_at ?? '';
    if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
    return left.gradeDir < right.gradeDir
      ? -1
      : left.gradeDir > right.gradeDir
        ? 1
        : 0;
  });
  return entries;
}
