import { type ChildProcess, spawn } from 'node:child_process';
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  openSync,
} from 'node:fs';
import { resolve } from 'node:path';

const TERM_GRACE_MS = 250;
const KILL_GRACE_MS = 250;
const POLL_INTERVAL_MS = 10;

export type OwnedProcessResult = {
  code: number | null;
  signal: string | null;
  stop: 'timed_out' | 'cancelled' | null;
  cleanup_complete: boolean;
};

export type RunOwnedProcessArgs = {
  executable: string;
  argv: string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  stdoutPath: string;
  stderrPath: string;
  deadlineAtMs: number;
  signal: AbortSignal;
  onSpawn?: (child: ChildProcess) => void;
};

type LeaderExit = {
  code: number | null;
  signal: string | null;
};

class ProcessObserverError extends Error {
  readonly cleanup_complete: boolean;

  constructor(message: string, cleanupComplete: boolean) {
    super(message);
    this.name = 'ProcessObserverError';
    this.cleanup_complete = cleanupComplete;
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') throw error;
  }
}

async function waitForGroupGone(
  pid: number,
  allowanceMs: number,
): Promise<boolean> {
  const deadline = Date.now() + allowanceMs;
  while (Date.now() <= deadline) {
    try {
      if (!processGroupExists(pid)) return true;
    } catch {
      return false;
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  }
  try {
    return !processGroupExists(pid);
  } catch {
    return false;
  }
}

/**
 * Stop every process in a detached POSIX process group. The leader can exit
 * while a child still owns the output descriptors, so group membership is
 * checked independently of ChildProcess's `close` event.
 */
async function cleanupProcessGroup(pid: number): Promise<boolean> {
  let exists: boolean;
  try {
    exists = processGroupExists(pid);
  } catch {
    return false;
  }
  if (!exists) return true;

  let termSucceeded = true;
  try {
    signalProcessGroup(pid, 'SIGTERM');
  } catch {
    termSucceeded = false;
  }
  if (await waitForGroupGone(pid, TERM_GRACE_MS)) return termSucceeded;

  let killSucceeded = true;
  try {
    signalProcessGroup(pid, 'SIGKILL');
  } catch {
    killSucceeded = false;
  }
  const gone = await waitForGroupGone(pid, KILL_GRACE_MS);
  return termSucceeded && killSucceeded && gone;
}

function openDiagnostic(path: string): number {
  const fd = openSync(
    path,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_TRUNC |
      (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
    return fd;
  } catch (error: unknown) {
    closeSync(fd);
    throw error;
  }
}

function unsupportedProcessTreePlatform(): Error {
  return new Error(
    `owned checker processes are unsupported on ${process.platform}; only Linux and Darwin provide the required process-group ownership`,
  );
}

/**
 * Launch one checker with closed stdin, file-backed diagnostics, and a
 * process group owned by quorum. This intentionally does not use a pipe's
 * `close` event as a settlement signal: a descendant may retain the file
 * descriptor after the leader has exited.
 */
export async function runOwnedProcess(
  args: RunOwnedProcessArgs,
): Promise<OwnedProcessResult> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw unsupportedProcessTreePlatform();
  }
  if (!Number.isFinite(args.deadlineAtMs) || args.deadlineAtMs <= 0) {
    throw new Error('checker deadline must be positive and finite');
  }
  if (resolve(args.stdoutPath) === resolve(args.stderrPath)) {
    throw new Error('checker stdout and stderr paths must be different');
  }

  const stdoutFd = openDiagnostic(args.stdoutPath);
  let stderrFd: number | undefined;
  try {
    stderrFd = openDiagnostic(args.stderrPath);
  } catch (error: unknown) {
    closeSync(stdoutFd);
    throw error;
  }

  let descriptorsClosed = false;
  const closeDiagnostics = (): void => {
    if (descriptorsClosed) return;
    descriptorsClosed = true;
    closeSync(stdoutFd);
    closeSync(stderrFd);
  };

  try {
    if (args.signal.aborted) {
      return {
        code: null,
        signal: null,
        stop: 'cancelled',
        cleanup_complete: true,
      };
    }
    if (Date.now() >= args.deadlineAtMs) {
      return {
        code: null,
        signal: null,
        stop: 'timed_out',
        cleanup_complete: true,
      };
    }

    let child: ChildProcess;
    try {
      child = spawn(args.executable, [...args.argv], {
        cwd: args.cwd,
        env: { ...args.env },
        detached: true,
        shell: false,
        stdio: ['ignore', stdoutFd, stderrFd],
      });
    } finally {
      closeDiagnostics();
    }

    const pid = child.pid;
    if (pid === undefined) {
      // Node reports an undefined PID for an asynchronous spawn failure (for
      // example ENOENT). Attach both listeners before awaiting so the error is
      // observed rather than becoming an unhandled ChildProcess event.
      const spawnFailure = new Promise<Error>((resolvePromise) => {
        child.once('error', resolvePromise);
      });
      const exitedWithoutPid = new Promise<void>((resolvePromise) => {
        child.once('exit', () => resolvePromise());
      });
      const error = await Promise.race([
        spawnFailure,
        exitedWithoutPid.then(() => null),
      ]);
      throw error ?? new Error('owned checker process did not expose a PID');
    }

    let leaderExit: LeaderExit | null = null;
    let spawnError: Error | null = null;
    let resolveExit: ((value: LeaderExit) => void) | undefined;
    const exitPromise = new Promise<LeaderExit>((resolvePromise) => {
      resolveExit = resolvePromise;
    });
    let cleanupPromise: Promise<boolean> | undefined;
    let stop: OwnedProcessResult['stop'] = null;
    let stopResolver: (() => void) | undefined;
    const stopPromise = new Promise<void>((resolvePromise) => {
      stopResolver = resolvePromise;
    });
    let settled = false;

    const beginCleanup = (): Promise<boolean> => {
      cleanupPromise ??= cleanupProcessGroup(pid);
      return cleanupPromise;
    };

    const beginStop = (cause: 'timed_out' | 'cancelled'): void => {
      if (settled) return;
      stop ??= cause;
      void beginCleanup();
      stopResolver?.();
    };

    const onAbort = (): void => beginStop('cancelled');
    const timeoutMs = Math.min(
      2_147_483_647,
      Math.max(0, args.deadlineAtMs - Date.now()),
    );
    const timeout = setTimeout(() => beginStop('timed_out'), timeoutMs);
    args.signal.addEventListener('abort', onAbort, { once: true });
    // Cover an abort that lands between the pre-spawn check and listener
    // registration. The once-listener is harmless when the event was already
    // delivered; this explicit check closes that small race.
    if (args.signal.aborted) beginStop('cancelled');

    child.once('error', (error: Error) => {
      spawnError = error;
      if (leaderExit === null) {
        leaderExit = { code: null, signal: null };
        resolveExit?.(leaderExit);
      }
    });
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      leaderExit = { code, signal };
      resolveExit?.(leaderExit);
      if (stop === null) {
        settled = true;
        clearTimeout(timeout);
        args.signal.removeEventListener('abort', onAbort);
      }
    });

    let observerError: unknown;
    let observerThrew = false;
    try {
      args.onSpawn?.(child);
    } catch (error: unknown) {
      observerThrew = true;
      observerError = error;
      void beginCleanup();
    }

    if (observerThrew) {
      let cleanup: boolean;
      try {
        cleanup = await beginCleanup();
      } catch {
        cleanup = false;
      }
      settled = true;
      clearTimeout(timeout);
      args.signal.removeEventListener('abort', onAbort);
      await Promise.race([exitPromise, sleep(TERM_GRACE_MS + KILL_GRACE_MS)]);
      if (!cleanup) {
        throw new ProcessObserverError(
          `checker spawn observer failed and process cleanup did not complete: ${String(observerError)}`,
          false,
        );
      }
      throw observerError ?? new Error('checker spawn observer failed');
    }

    await Promise.race([exitPromise, stopPromise]);
    const cleanup = await beginCleanup();
    settled = true;
    clearTimeout(timeout);
    args.signal.removeEventListener('abort', onAbort);
    const exit = leaderExit ?? (await exitPromise);
    if (spawnError !== null) throw spawnError;
    return {
      code: exit.code,
      signal: exit.signal,
      stop,
      cleanup_complete: cleanup,
    };
  } finally {
    // The descriptors are closed after spawn, or here if spawn itself threw.
    // The guard prevents a later callback from reusing and losing either fd.
    // (The normal path closes them in the spawn finally block above.)
    closeDiagnostics();
  }
}
