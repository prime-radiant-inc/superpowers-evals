import { createHash } from 'node:crypto';
import type {
  CheckerInput,
  CheckerResult,
  EvidenceFile,
} from '../contracts/grading.ts';
import {
  CheckerInputSchema,
  CheckerResultSchema,
  CriterionSchema,
  EvidenceFileSchema,
  EvidenceRefSchema,
} from '../contracts/grading.ts';
import { assertLogicalEvidence, readPinnedRegularFile } from './files.ts';

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Validate the frozen input and its exhaustive logical evidence inventory. */
export function assertCheckerInput(input: CheckerInput): CheckerInput {
  const parsed = CheckerInputSchema.parse(input);
  const seen = new Set<string>();
  for (const criterion of parsed.criteria) {
    CriterionSchema.parse(criterion);
    if (seen.has(criterion.criterion_id)) {
      throw new Error(
        `checker input has duplicate criterion: ${criterion.criterion_id}`,
      );
    }
    seen.add(criterion.criterion_id);
  }
  assertLogicalEvidence(parsed.evidence_root, parsed.inventory);
  return parsed;
}

function safeReferencePath(path: string): void {
  // RelativePathSchema predates this adapter and treats a POSIX-hosted
  // `C:/...` spelling as ordinary components. References use portable stored
  // paths, so reject drive-qualified paths explicitly at the real boundary.
  if (/^[A-Za-z]:/.test(path) || path.startsWith('//')) {
    throw new Error(`evidence reference must be relative, got ${path}`);
  }
}

function expectedFile(
  files: readonly EvidenceFile[],
  path: string,
  kind: 'input' | 'artifact',
): EvidenceFile {
  const found = files.find((file) => file.path === path);
  if (found === undefined) {
    throw new Error(
      `${kind} evidence reference is not in its inventory: ${path}`,
    );
  }
  return found;
}

function assertArtifactInventory(files: readonly EvidenceFile[]): void {
  let previous: string | undefined;
  const seen = new Set<string>();
  for (const file of files) {
    EvidenceFileSchema.parse(file);
    if (seen.has(file.path)) {
      throw new Error(
        `checker artifact inventory has duplicate path: ${file.path}`,
      );
    }
    if (previous !== undefined && previous >= file.path) {
      throw new Error(
        'checker artifact inventory must be sorted by POSIX path',
      );
    }
    previous = file.path;
    seen.add(file.path);
  }
}

function validateReference(
  reference: unknown,
  input: CheckerInput,
  artifactRoot: string,
  artifacts: readonly EvidenceFile[],
): void {
  const parsed = EvidenceRefSchema.parse(reference);
  safeReferencePath(parsed.path);
  const root = parsed.kind === 'input' ? input.evidence_root : artifactRoot;
  const inventory = parsed.kind === 'input' ? input.inventory : artifacts;
  const expected = expectedFile(inventory, parsed.path, parsed.kind);
  const bytes = readPinnedRegularFile(root, parsed.path);
  if (bytes.length !== expected.size || digest(bytes) !== expected.sha256) {
    throw new Error(
      `${parsed.kind} evidence reference changed: ${parsed.path}`,
    );
  }
  if (
    parsed.quote !== undefined &&
    !bytes.includes(Buffer.from(parsed.quote))
  ) {
    throw new Error(`evidence quote is absent from ${parsed.path}`);
  }
}

/** Validate a checker result and every evidence/artifact reference it cites. */
export function validateCheckerResult(args: {
  value: unknown;
  input: CheckerInput;
  artifactRoot: string;
  artifacts: EvidenceFile[];
}): CheckerResult {
  const input = assertCheckerInput(args.input);
  assertArtifactInventory(args.artifacts);
  const result = CheckerResultSchema.parse(args.value);
  if (result.invocation_id !== input.invocation_id) {
    throw new Error(
      'checker result invocation_id does not match checker input',
    );
  }
  if (result.check_id !== input.check_id) {
    throw new Error('checker result check_id does not match checker input');
  }
  const expected = new Set(
    input.criteria.map((criterion) => criterion.criterion_id),
  );
  const actual = new Set(
    result.criteria.map((criterion) => criterion.criterion_id),
  );
  if (
    actual.size !== result.criteria.length ||
    actual.size !== expected.size ||
    [...actual].some((criterionId) => !expected.has(criterionId))
  ) {
    throw new Error(
      'checker result criteria do not exactly cover this check assignment',
    );
  }
  for (const criterion of result.criteria) {
    for (const reference of criterion.evidence) {
      validateReference(reference, input, args.artifactRoot, args.artifacts);
    }
  }
  return result;
}
