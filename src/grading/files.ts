import { createHash } from 'node:crypto';
import {
  closeSync,
  type Dirent,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { readPinnedNoFollowBytes } from '../appliance/credential-scope.ts';
import { createDurableMarker } from '../campaign/journal.ts';
import { jcsCanonicalize, sha256Hex } from '../contracts/campaign/digest.ts';
import { EvidenceIndexSchema } from '../contracts/conversation.ts';
import {
  type EvidenceFile,
  EvidenceFileSchema,
  RelativePathSchema,
} from '../contracts/grading.ts';

const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const READ_ONLY = fsConstants.O_RDONLY | NOFOLLOW;

export const AvailabilityEntrySchema = z
  .object({
    path: RelativePathSchema,
    status: z.enum(['available', 'missing', 'omitted']),
    reason: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (
      (entry.status === 'missing' || entry.status === 'omitted') &&
      entry.reason === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: `${entry.status} availability entries require a reason`,
      });
    }
  });
export type AvailabilityEntry = z.infer<typeof AvailabilityEntrySchema>;

export const AvailabilitySchema = z
  .object({
    schema_version: z.literal(1),
    completion: z.enum(['completed', 'incomplete', 'unknown']),
    limitations: z.array(z.string()),
    files: z.array(AvailabilityEntrySchema),
  })
  .strict()
  .superRefine((availability, ctx) => {
    const paths = new Set<string>();
    availability.files.forEach((entry, index) => {
      if (paths.has(entry.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['files', index, 'path'],
          message: `duplicate availability path: ${entry.path}`,
        });
      }
      paths.add(entry.path);
    });
  });
export type Availability = z.infer<typeof AvailabilitySchema>;

function fileError(path: string, message: string): Error {
  return new Error(`evidence file ${path}: ${message}`);
}

function isSameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}

function relativePath(root: string, path: string): string {
  const result = relative(root, path).split(sep).join('/');
  RelativePathSchema.parse(result);
  return result;
}

function assertRealDirectory(root: string): void {
  let stats: Stats;
  try {
    stats = lstatSync(root);
  } catch (error: unknown) {
    throw fileError(root, `cannot inspect root: ${String(error)}`);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw fileError(root, 'root must be a real directory');
  }
}

function assertContainedRegularPath(root: string, path: string): string {
  RelativePathSchema.parse(path);
  assertRealDirectory(root);
  const components = path.split('/');
  let current = root;
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch (error: unknown) {
      throw fileError(path, `path is missing: ${String(error)}`);
    }
    if (stats.isSymbolicLink()) {
      throw fileError(path, 'path contains a symlink');
    }
    if (index === components.length - 1) {
      if (!stats.isFile()) throw fileError(path, 'path is not a regular file');
    } else if (!stats.isDirectory()) {
      throw fileError(path, 'path contains a non-directory component');
    }
  }
  return current;
}

/** Validate a source-root-relative directory without following any path
 * component. Callers use this before recursive traversal so an ancestor link
 * cannot redirect a selected evidence tree outside the retained run. */
export function assertContainedDirectoryPath(
  root: string,
  path: string,
): string {
  RelativePathSchema.parse(path);
  assertRealDirectory(root);
  let current = root;
  for (const component of path.split('/')) {
    current = join(current, component);
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch (error: unknown) {
      throw fileError(path, `path is missing: ${String(error)}`);
    }
    if (stats.isSymbolicLink()) {
      throw fileError(path, 'path contains a symlink');
    }
    if (!stats.isDirectory()) {
      throw fileError(path, 'path contains a non-directory component');
    }
  }
  return current;
}

/** Read a contained regular file without following its final path component.
 * The descriptor and path inode are checked again after reading so a source
 * replacement cannot silently turn an authenticated file into another file. */
export function readRegularFile(root: string, path: string): Buffer {
  const fullPath = assertContainedRegularPath(root, path);
  let fd: number;
  try {
    fd = openSync(fullPath, READ_ONLY);
  } catch (error: unknown) {
    throw fileError(path, `cannot open regular file: ${String(error)}`);
  }
  try {
    const initial = fstatSync(fd);
    if (!initial.isFile()) throw fileError(path, 'opened entry is not regular');
    const bytes = readFileSync(fd);
    const final = fstatSync(fd);
    const current = lstatSync(fullPath);
    if (
      !isSameFile(initial, final) ||
      !isSameFile(initial, current) ||
      bytes.length !== final.size
    ) {
      throw fileError(path, 'file changed while it was being read');
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Read a source file through pinned directory descriptors. The ordinary
 * helper above preserves the general storage API; retained-source adapters
 * use this stricter variant so an ancestor directory replaced between
 * validation and open cannot redirect the read. Retained-source preparation
 * explicitly supports only the Linux and Darwin pinned traversal platforms. */
export function readPinnedRegularFile(root: string, path: string): Buffer {
  RelativePathSchema.parse(path);
  assertRealDirectory(root);
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw fileError(
      path,
      `pinned source reads are unsupported on ${process.platform}`,
    );
  }
  try {
    const bytes = readPinnedNoFollowBytes(
      root,
      path.split('/'),
      `evidence file ${path}`,
      true,
    );
    if (bytes === null) {
      throw fileError(path, 'path is missing');
    }
    return bytes;
  } catch (error: unknown) {
    throw fileError(
      path,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function digestBytes(bytes: Buffer): EvidenceFile {
  return {
    path: '',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function digestRegularFile(root: string, path: string): EvidenceFile {
  const bytes = readRegularFile(root, path);
  return { ...digestBytes(bytes), path };
}

/** Inventory every regular file below a real directory. Symlinks and special
 * entries fail closed; callers must explicitly curate any tree containing
 * dependency links before invoking this function. */
export function inventoryFiles(root: string): EvidenceFile[] {
  assertRealDirectory(root);
  const found: EvidenceFile[] = [];
  const walk = (directory: string, displayDirectory: string): void => {
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error: unknown) {
      throw fileError(
        displayDirectory || root,
        `cannot list directory: ${String(error)}`,
      );
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      const path = relativePath(root, fullPath);
      if (entry.isSymbolicLink()) {
        throw fileError(path, 'symlinks are not admissible evidence');
      }
      if (entry.isDirectory()) {
        walk(fullPath, path);
      } else if (entry.isFile()) {
        found.push(digestRegularFile(root, path));
      } else {
        throw fileError(path, 'only regular files are admissible evidence');
      }
    }
  };
  walk(root, '');
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function assertSortedUnique(files: readonly EvidenceFile[]): void {
  let previous: string | undefined;
  const seen = new Set<string>();
  for (const file of files) {
    EvidenceFileSchema.parse(file);
    if (seen.has(file.path)) {
      throw new Error(`evidence inventory has duplicate path: ${file.path}`);
    }
    if (previous !== undefined && previous >= file.path) {
      throw new Error('evidence inventory must be sorted by POSIX path');
    }
    previous = file.path;
    seen.add(file.path);
  }
}

/** Re-read every regular file and compare the complete inventory. */
export function assertInventory(
  root: string,
  files: readonly EvidenceFile[],
): void {
  assertSortedUnique(files);
  const actual = inventoryFiles(root);
  if (jcsCanonicalize(actual) !== jcsCanonicalize(files)) {
    throw new Error(`evidence inventory mismatch for ${root}`);
  }
}

/** The logical evidence view excludes only the generated index metadata. */
export function inventoryLogicalEvidence(root: string): EvidenceFile[] {
  const all = inventoryFiles(root);
  const index = all.find((file) => file.path === 'index.json');
  if (index === undefined) {
    throw new Error(
      `logical evidence index missing: ${join(root, 'index.json')}`,
    );
  }
  let parsed: ReturnType<typeof EvidenceIndexSchema.parse>;
  try {
    parsed = EvidenceIndexSchema.parse(
      JSON.parse(readRegularFile(root, 'index.json').toString('utf8')),
    );
  } catch (error: unknown) {
    throw new Error(`logical evidence index is invalid: ${String(error)}`);
  }
  const logical = all.filter((file) => file.path !== 'index.json');
  const paths = logical.map((file) => file.path);
  if (jcsCanonicalize(paths) !== jcsCanonicalize(parsed.files)) {
    throw new Error('logical evidence index does not match regular files');
  }
  return logical;
}

/** Verify a derived index and the exact logical inventory expected by a
 * checker. This is intentionally separate from exhaustive source checks. */
export function assertLogicalEvidence(
  root: string,
  files: readonly EvidenceFile[],
): void {
  assertSortedUnique(files);
  const actual = inventoryLogicalEvidence(root);
  if (jcsCanonicalize(actual) !== jcsCanonicalize(files)) {
    throw new Error(`logical evidence inventory mismatch for ${root}`);
  }
}

/** Hash only canonical relative inventory/content metadata. The caller's
 * grade ID, snapshot path and import timestamp never enter this digest. */
export function evidenceDigest(files: readonly EvidenceFile[]): string {
  assertSortedUnique(files);
  return sha256Hex(jcsCanonicalize(files));
}

function ensureDirectoryChain(path: string): void {
  const components = path
    .split('/')
    .filter((component) => component.length > 0);
  let current = isAbsolute(path) ? '/' : '.';
  for (const component of components) {
    current = join(current, component);
    const existing = lstatSync(current, { throwIfNoEntry: false });
    if (existing === undefined) {
      mkdirSync(current, { mode: 0o700 });
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`destination path is not a real directory: ${current}`);
    }
  }
}

/** Copy selected regular files while retaining their relative names. */
export function copyRegularFiles(
  sourceRoot: string,
  destinationRoot: string,
  paths: readonly string[],
  expectedFiles?: readonly EvidenceFile[],
): EvidenceFile[] {
  assertRealDirectory(sourceRoot);
  ensureDirectoryChain(destinationRoot);
  const expected = new Map<string, EvidenceFile>();
  if (expectedFiles !== undefined) {
    for (const file of expectedFiles) {
      const parsed = EvidenceFileSchema.parse(file);
      if (expected.has(parsed.path)) {
        throw new Error(
          `authenticated evidence inventory has duplicate path: ${parsed.path}`,
        );
      }
      expected.set(parsed.path, parsed);
    }
  }
  const pending: { path: string; bytes: Buffer }[] = [];
  for (const path of paths) {
    RelativePathSchema.parse(path);
    const expectedFile =
      expectedFiles === undefined ? undefined : expected.get(path);
    if (expectedFiles !== undefined && expectedFile === undefined) {
      throw new Error(`authenticated evidence inventory omits ${path}`);
    }
    const bytes = readPinnedRegularFile(sourceRoot, path);
    const actual = digestBytes(bytes);
    if (
      expectedFile !== undefined &&
      (actual.size !== expectedFile.size ||
        actual.sha256 !== expectedFile.sha256)
    ) {
      throw new Error(`authenticated evidence mismatch for ${path}`);
    }
    pending.push({ path, bytes });
  }
  const copied: EvidenceFile[] = [];
  for (const { path, bytes } of pending) {
    const destination = join(destinationRoot, ...path.split('/'));
    ensureDirectoryChain(dirname(destination));
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    const fd = openSync(destination, READ_ONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    copied.push({ ...digestBytes(bytes), path });
  }
  return copied.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
}

/** Publish a newly-created derived index. Existing indexes are never replaced. */
export function writeDerivedIndex(
  root: string,
  files: readonly EvidenceFile[],
): void {
  assertSortedUnique(files);
  const body = `${JSON.stringify({ files: files.map((file) => file.path) }, null, 2)}\n`;
  createDurableMarker(join(root, 'index.json'), body);
}

export function writeAvailability(root: string, value: Availability): void {
  const parsed = AvailabilitySchema.parse(value);
  const body = `${JSON.stringify(parsed, null, 2)}\n`;
  createDurableMarker(join(root, 'availability.json'), body);
}

export function readAvailability(root: string): Availability {
  try {
    return AvailabilitySchema.parse(
      JSON.parse(readRegularFile(root, 'availability.json').toString('utf8')),
    );
  } catch (error: unknown) {
    throw new Error(`availability.json is invalid: ${String(error)}`);
  }
}
