import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fchmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { join, parse, relative, resolve, sep } from 'node:path';
import type {
  CheckerExecution,
  CheckerInput,
  CheckerResult,
  EvidenceFile,
} from '../contracts/grading.ts';
import { CheckerInputSchema } from '../contracts/grading.ts';
import { inventoryFiles, readPinnedRegularFile } from './files.ts';
import {
  type OwnedProcessResult,
  type RunOwnedProcessArgs,
  runOwnedProcess,
} from './process.ts';
import { assertCheckerInput, validateCheckerResult } from './validate.ts';

export { validateCheckerResult } from './validate.ts';

export type CheckContext = {
  input: CheckerInput;
  checkDir: string;
  env: Readonly<Record<string, string>>;
  signal: AbortSignal;
  /** Runtime copy of the frozen implementation identity supplied by Task 6. */
  expectedImplementation?: { path: string; sha256: string };
  /** Observer for the existing active-child cancellation integration. */
  onSpawn?: (child: ChildProcess) => void;
};

const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function execution(
  checkId: string,
  status: CheckerExecution['status'],
  fields: {
    result?: CheckerResult | null;
    artifacts?: EvidenceFile[];
    error?: string | null;
    cleanupComplete?: boolean;
    usage?: CheckerExecution['usage'];
    accountingSource?: CheckerExecution['accounting_source'];
  } = {},
): CheckerExecution {
  const result = fields.result ?? null;
  const usage = fields.usage ?? {
    value: null,
    complete: false,
  };
  return {
    check_id: checkId,
    status,
    result: status === 'completed' ? result : null,
    usage,
    accounting_source:
      fields.accountingSource ??
      (result?.usage === undefined ? 'none' : 'checker-reported'),
    artifacts: fields.artifacts ?? [],
    error: fields.error ?? null,
    cleanup_complete: fields.cleanupComplete ?? true,
  };
}

function ensureRealDirectory(path: string, label: string): void {
  const target = resolve(path);
  const root = parse(target).root;
  let currentPath = root;
  const components = relative(root, target)
    .split(sep)
    .filter((component) => component.length > 0);
  for (const component of components) {
    currentPath = join(currentPath, component);
    const stat = lstatSync(currentPath, { throwIfNoEntry: false });
    if (stat === undefined) {
      mkdirSync(currentPath, { mode: 0o700 });
    }
    const current = lstatSync(currentPath, { throwIfNoEntry: false });
    if (
      current === undefined ||
      current.isSymbolicLink() ||
      !current.isDirectory()
    ) {
      throw new Error(`${label} must be a real directory: ${path}`);
    }
  }
  if (target !== root) chmodSync(target, 0o700);
}

function ensureEmptyArtifacts(path: string): void {
  if (readdirSync(path).length > 0) {
    throw new Error('checker artifacts directory must start empty');
  }
}

function writeReadOnlyInput(path: string, value: CheckerInput): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
    0o400,
  );
  try {
    fchmodSync(fd, 0o400);
    writeSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  return bytes;
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function executableIdentity(
  executable: string,
  expected: CheckContext['expectedImplementation'],
): void {
  const resolved = resolve(executable);
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined)
    throw new Error(`checker executable is missing: ${resolved}`);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`checker executable must be a regular file: ${resolved}`);
  }
  if ((stat.mode & 0o111) === 0) {
    throw new Error(`checker executable is not executable: ${resolved}`);
  }
  if (expected !== undefined) {
    if (resolve(expected.path) !== resolved) {
      throw new Error(
        'checker executable does not match frozen implementation path',
      );
    }
    if (!/^[a-f0-9]{64}$/.test(expected.sha256)) {
      throw new Error('frozen checker implementation hash is invalid');
    }
    const actual = digest(readFileSync(resolved));
    if (actual !== expected.sha256) {
      throw new Error(
        'checker executable does not match frozen implementation digest',
      );
    }
  }
}

function stableDiagnostic(path: string, checkDir: string): string {
  const relativePath = resolve(path).startsWith(`${resolve(checkDir)}/`)
    ? resolve(path).slice(resolve(checkDir).length + 1)
    : null;
  if (relativePath === null || relativePath.includes('/')) {
    throw new Error(
      `checker diagnostic escaped its private directory: ${path}`,
    );
  }
  try {
    return readPinnedRegularFile(checkDir, relativePath).toString('utf8');
  } catch (error: unknown) {
    return `[diagnostic unavailable: ${message(error)}]`;
  }
}

function stableArtifacts(path: string): EvidenceFile[] {
  return inventoryFiles(path);
}

function assertInputFileStable(
  path: string,
  expected: Buffer,
  checkDir: string,
): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('checker input file is no longer a regular file');
  }
  if ((stat.mode & 0o222) !== 0) {
    throw new Error('checker input file is no longer read-only');
  }
  const actual = readPinnedRegularFile(checkDir, 'input.json');
  if (!actual.equals(expected)) {
    throw new Error('checker input file changed during execution');
  }
}

function stopError(result: OwnedProcessResult): string | null {
  if (result.stop === 'timed_out') return 'checker timed out';
  if (result.stop === 'cancelled') return 'checker was cancelled';
  if (!result.cleanup_complete)
    return 'checker process cleanup did not complete';
  return null;
}

function processError(result: OwnedProcessResult): string | null {
  const stopped = stopError(result);
  if (stopped !== null) return stopped;
  if (result.signal !== null) return `checker terminated by ${result.signal}`;
  if (result.code !== 0) {
    return `checker exited with code ${result.code === null ? 'null' : result.code}`;
  }
  return null;
}

function usageFor(result: CheckerResult): CheckerExecution['usage'] {
  return result.usage ?? { value: null, complete: false };
}

/** Execute one ordinary checker as a real, owned process. */
export async function runExecutableCheck(
  executable: string,
  context: CheckContext,
): Promise<CheckerExecution> {
  const checkId = context.input.check_id;
  const checkDir = resolve(context.checkDir);
  const artifactRoot = join(checkDir, 'artifacts');
  const inputPath = join(checkDir, 'input.json');
  const stdoutPath = join(checkDir, 'stdout.log');
  const stderrPath = join(checkDir, 'stderr.log');
  let artifacts: EvidenceFile[] = [];
  let processResult: OwnedProcessResult | undefined;
  try {
    const input = CheckerInputSchema.parse(context.input);
    ensureRealDirectory(checkDir, 'checker directory');
    ensureRealDirectory(artifactRoot, 'checker artifacts directory');
    ensureEmptyArtifacts(artifactRoot);
    assertCheckerInput(input);
    executableIdentity(executable, context.expectedImplementation);
    const inputBytes = writeReadOnlyInput(inputPath, input);

    const processArgs: RunOwnedProcessArgs = {
      executable: resolve(executable),
      argv: [],
      cwd: artifactRoot,
      env: {
        ...context.env,
        QUORUM_CHECK_INPUT: inputPath,
      },
      stdoutPath,
      stderrPath,
      deadlineAtMs: input.deadline_at_ms,
      signal: context.signal,
    };
    if (context.onSpawn !== undefined) processArgs.onSpawn = context.onSpawn;
    processResult = await runOwnedProcess(processArgs);

    if (processResult.cleanup_complete) {
      artifacts = stableArtifacts(artifactRoot);
      // This is the dedicated Task 3 logical validator. It excludes only the
      // derived index, so a valid evidence snapshot is not rejected for its
      // generated metadata while mutation is still detected.
      assertCheckerInput(input);
      assertInputFileStable(inputPath, inputBytes, checkDir);
    }

    const output = stableDiagnostic(stdoutPath, checkDir);
    const diagnostic = stableDiagnostic(stderrPath, checkDir);
    const lifecycleError = processError(processResult);
    if (lifecycleError !== null) {
      return execution(checkId, processResult.stop ?? 'errored', {
        artifacts: processResult.cleanup_complete ? artifacts : [],
        cleanupComplete: processResult.cleanup_complete,
        error: `${lifecycleError}${diagnostic.length > 0 ? `: ${diagnostic}` : ''}`,
      });
    }

    let value: unknown;
    try {
      value = JSON.parse(output) as unknown;
    } catch (error: unknown) {
      return execution(checkId, 'errored', {
        artifacts,
        error: `checker stdout is not valid JSON: ${message(error)}`,
      });
    }
    try {
      const result = validateCheckerResult({
        value,
        input,
        artifactRoot,
        artifacts,
      });
      return execution(checkId, 'completed', {
        result,
        artifacts,
        usage: usageFor(result),
        accountingSource:
          result.usage === undefined ? 'none' : 'checker-reported',
        error: null,
        cleanupComplete: true,
      });
    } catch (error: unknown) {
      return execution(checkId, 'errored', {
        artifacts,
        error: `checker result is invalid: ${message(error)}`,
      });
    }
  } catch (error: unknown) {
    const cleanupComplete =
      processResult?.cleanup_complete ??
      (error instanceof Error &&
      'cleanup_complete' in error &&
      typeof error.cleanup_complete === 'boolean'
        ? error.cleanup_complete
        : true);
    return execution(checkId, 'errored', {
      artifacts: cleanupComplete ? artifacts : [],
      cleanupComplete,
      error: message(error),
    });
  }
}
