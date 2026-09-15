import { expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CheckerInput,
  GradeAllocation,
} from '../src/contracts/grading.ts';
import { envSnapshot } from '../src/env.ts';
import {
  type CheckContext,
  runExecutableCheck,
} from '../src/grading/executable.ts';
import { prepareRetainedInput } from '../src/grading/input.ts';
import { runOwnedProcessWithTestRuntime } from '../src/grading/process.ts';
import { parseRubric } from '../src/grading/recipe.ts';
import { allocateGrade } from '../src/grading/store.ts';
import { createGradingFixture } from './grading-fixture.ts';

const hash = (bytes: string | Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

function checkerEnv(): Record<string, string> {
  const host = envSnapshot();
  return {
    PATH: host['PATH'] ?? '/usr/bin:/bin',
    HOME: host['HOME'] ?? '/tmp',
    LANG: 'C',
    LC_ALL: 'C',
  };
}

function writeChecker(root: string, name: string, body: string): string {
  const path = join(root, name);
  writeFileSync(path, `#!/usr/bin/env bun\n${body}\n`, { mode: 0o755 });
  return path;
}

function makeInput(
  fixture: ReturnType<typeof createGradingFixture>,
  allocation: GradeAllocation,
): CheckerInput {
  const retained = prepareRetainedInput(fixture.runDir, allocation);
  const rubric = parseRubric(readFileSync(fixture.rubricPath, 'utf8'));
  return {
    schema_version: 1,
    invocation_id: 'invocation-001',
    check_id: 'check-001',
    evidence_root: retained.root,
    inventory: retained.files,
    rubric_sha256: rubric.sha256,
    criteria: rubric.criteria,
    config: {},
    connection: null,
    deadline_at_ms: Date.now() + 5_000,
  };
}

function contextFor(
  input: CheckerInput,
  checkDir: string,
  signal = new AbortController().signal,
  extra: Partial<CheckContext> = {},
): CheckContext {
  return {
    input,
    checkDir,
    env: checkerEnv(),
    signal,
    ...extra,
  };
}

function fixtureRun(
  callback: (
    fixture: ReturnType<typeof createGradingFixture>,
    input: CheckerInput,
    checkDir: string,
  ) => Promise<void>,
): Promise<void> {
  const fixture = createGradingFixture();
  const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
  const input = makeInput(fixture, allocation);
  const checkDir = join(fixture.root, 'check');
  mkdirSync(checkDir, { recursive: true });
  return callback(fixture, input, checkDir).finally(() => fixture.cleanup());
}

function validResult(_input: CheckerInput, verdict = 'pass'): string {
  return `const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());
const criteria = input.criteria.map((criterion) => ({
  criterion_id: criterion.criterion_id,
  verdict: ${JSON.stringify(verdict)},
  observation: 'Observed retained output',
  basis: 'Compared against the retained delivery',
  limitations: '',
  evidence: [{ kind: 'input', path: 'output/review.txt' }],
}));
process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));`;
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function termResistantLauncher(): string {
  return `import { spawn } from 'node:child_process';
const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); await Bun.write('child.ready', 'ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'ignore'] });
while (!(await Bun.file('child.ready').exists())) await Bun.sleep(5);
await Bun.write('child.pid', String(child.pid));
await Bun.sleep(250);
const criteria = input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: 'pass', observation: 'Observed retained output', basis: 'Compared against the retained delivery', limitations: '', evidence: [{ kind: 'input', path: 'output/review.txt' }] }));
process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));
process.exit(0);`;
}

test('accepts a real executable pass and a semantic failure with exit zero', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const pass = await runExecutableCheck(
      fixture.checkerPath,
      contextFor(input, checkDir),
    );
    expect(pass.status).toBe('completed');
    expect(pass.result?.criteria).toHaveLength(2);
    expect(pass.cleanup_complete).toBe(true);

    const failPath = writeChecker(
      fixture.root,
      'semantic-fail.mjs',
      validResult(input, 'fail'),
    );
    const failDir = join(fixture.root, 'semantic-fail-check');
    const fail = await runExecutableCheck(failPath, contextFor(input, failDir));
    expect(fail.status).toBe('completed');
    expect(fail.result?.criteria.every((row) => row.verdict === 'fail')).toBe(
      true,
    );
  });
});

test('keeps file-backed diagnostics and refuses a nonzero checker', async () => {
  await fixtureRun(async (_fixture, input, checkDir) => {
    const path = writeChecker(
      checkDir,
      'nonzero.mjs',
      `process.stdout.write(JSON.stringify({ nope: true }));
process.stderr.write('diagnostic from checker');
process.exit(7);`,
    );
    const result = await runExecutableCheck(
      path,
      contextFor(input, join(checkDir, 'nonzero-check')),
    );
    expect(result.status).toBe('errored');
    expect(result.result).toBeNull();
    expect(result.error).toContain('code 7');
    expect(
      readFileSync(join(checkDir, 'nonzero-check', 'stdout.log'), 'utf8'),
    ).toContain('nope');
    expect(
      readFileSync(join(checkDir, 'nonzero-check', 'stderr.log'), 'utf8'),
    ).toContain('diagnostic from checker');
  });
});

test('rejects malformed JSON, wrong invocation IDs, and invalid references', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const malformed = writeChecker(
      fixture.root,
      'malformed.mjs',
      "process.stdout.write('{malformed');",
    );
    const malformedResult = await runExecutableCheck(
      malformed,
      contextFor(input, join(checkDir, 'malformed')),
    );
    expect(malformedResult.status).toBe('errored');
    expect(malformedResult.error).toMatch(/JSON/i);

    const wrongId = writeChecker(
      fixture.root,
      'wrong-id.mjs',
      validResult(input).replace('input.invocation_id', "'wrong-invocation'"),
    );
    const wrongIdResult = await runExecutableCheck(
      wrongId,
      contextFor(input, join(checkDir, 'wrong-id')),
    );
    expect(wrongIdResult.status).toBe('errored');
    expect(wrongIdResult.error).toMatch(/invocation/i);

    const invalidReference = writeChecker(
      fixture.root,
      'invalid-reference.mjs',
      validResult(input).replace(
        "path: 'output/review.txt'",
        "path: '../outside.txt'",
      ),
    );
    const invalidResult = await runExecutableCheck(
      invalidReference,
      contextFor(input, join(checkDir, 'invalid-reference')),
    );
    expect(invalidResult.status).toBe('errored');
    expect(invalidResult.error).toMatch(/reference|path|relative/i);
  });
});

test('accepts generated measurement references and checks quoted bytes', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const path = writeChecker(
      fixture.root,
      'measurement.mjs',
      `const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());
const finding = 'A required finding was omitted';
await Bun.write('test-output.txt', finding);
process.stdout.write(JSON.stringify({
  schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id,
  criteria: input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: 'fail',
    observation: finding, basis: 'Measured by the executable', limitations: '', evidence: [
      { kind: 'input', path: 'output/review.txt' },
      { kind: 'artifact', path: 'test-output.txt', quote: finding },
    ] })),
}));`,
    );
    const result = await runExecutableCheck(path, contextFor(input, checkDir));
    expect(result.status).toBe('completed');
    expect(result.artifacts).toEqual([
      expect.objectContaining({ path: 'test-output.txt' }),
    ]);
  });
});

test('rejects escaped Windows-drive references and non-regular artifacts', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const drivePath = writeChecker(
      fixture.root,
      'drive-reference.mjs',
      validResult(input).replace(
        "path: 'output/review.txt'",
        "path: 'C:/secret.txt'",
      ),
    );
    const driveResult = await runExecutableCheck(
      drivePath,
      contextFor(input, join(checkDir, 'drive-reference')),
    );
    expect(driveResult.status).toBe('errored');
    expect(driveResult.error).toMatch(/reference|absolute|drive|path/i);

    const symlink = writeChecker(
      fixture.root,
      'symlink-artifact.mjs',
      `const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());
await Bun.write('real.txt', 'measurement');
const { symlinkSync } = await import('node:fs');
symlinkSync('real.txt', 'link.txt');
process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria: input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: 'pass', observation: 'ok', basis: 'ok', limitations: '', evidence: [{ kind: 'artifact', path: 'link.txt' }] })) }));`,
    );
    const symlinkResult = await runExecutableCheck(
      symlink,
      contextFor(input, join(checkDir, 'symlink-artifact')),
    );
    expect(symlinkResult.status).toBe('errored');
    expect(symlinkResult.error).toMatch(/symlink|regular|artifact/i);
  });
});

test('detects evidence mutation after the checker settles', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const path = writeChecker(
      fixture.root,
      'mutate-input.mjs',
      `const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());
await Bun.write(input.evidence_root + '/output/review.txt', 'tampered');
process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria: input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: 'pass', observation: 'ok', basis: 'ok', limitations: '', evidence: [{ kind: 'input', path: 'output/review.txt' }] })) }));`,
    );
    const result = await runExecutableCheck(path, contextFor(input, checkDir));
    expect(result.status).toBe('errored');
    expect(result.result).toBeNull();
    expect(result.error).toMatch(/evidence|inventory|changed|digest/i);
  });
});

test('times out and cancels real processes with settled process groups', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const hang = writeChecker(
      fixture.root,
      'hang.mjs',
      'setInterval(() => {}, 1_000);',
    );
    const timedInput = { ...input, deadline_at_ms: Date.now() + 120 };
    const timed = await runExecutableCheck(
      hang,
      contextFor(timedInput, join(checkDir, 'timed-out')),
    );
    expect(timed.status).toBe('timed_out');
    expect(timed.cleanup_complete).toBe(true);

    const controller = new AbortController();
    const cancelledPromise = runExecutableCheck(
      hang,
      contextFor(input, join(checkDir, 'cancelled'), controller.signal),
    );
    setTimeout(() => controller.abort(), 80);
    const cancelled = await cancelledPromise;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cleanup_complete).toBe(true);
  });
});

test('gives a short positive deadline a deterministic execution window', async () => {
  await fixtureRun(async (_fixture, _input, checkDir) => {
    const controller = new AbortController();
    let now = 10_000;
    let alive = true;
    const child = new EventEmitter() as ChildProcess;
    Object.defineProperty(child, 'pid', { value: 91_337 });
    const runtime = {
      platform: 'linux' as const,
      now: () => now,
      spawn: () => {
        queueMicrotask(() => {
          // Model 30ms of checker work without making the qualification
          // depend on host process startup latency.
          now += 30;
          alive = false;
          child.emit('exit', 0, null);
        });
        return child;
      },
      kill: (_pid: number, signal: NodeJS.Signals | number) => {
        if (signal === 0 && alive) return;
        if (signal !== 0) alive = false;
        if (signal === 0) {
          const error = new Error(
            'process group absent',
          ) as NodeJS.ErrnoException;
          error.code = 'ESRCH';
          throw error;
        }
      },
    };
    const result = await runOwnedProcessWithTestRuntime(
      {
        executable: '/fixture/checker',
        argv: [],
        cwd: checkDir,
        env: {},
        stdoutPath: join(checkDir, 'stdout.log'),
        stderrPath: join(checkDir, 'stderr.log'),
        deadlineAtMs: now + 450,
        signal: controller.signal,
      },
      runtime,
    );
    expect(result).toEqual({
      code: 0,
      signal: null,
      stop: null,
      cleanup_complete: true,
    });
  });
});

test('cleans a surviving descendant after the leader exits', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const launcher = writeChecker(
      fixture.root,
      'launcher.mjs',
      `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
await Bun.write('child.pid', String(child.pid));
process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: '${input.invocation_id}', check_id: '${input.check_id}', criteria: [] }));
process.exit(0);`,
    );
    const result = await runExecutableCheck(
      launcher,
      contextFor(input, checkDir),
    );
    expect(result.status).toBe('errored');
    expect(result.cleanup_complete).toBe(true);
    const pidFile = join(checkDir, 'artifacts', 'child.pid');
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(pidIsAlive(pid)).toBe(false);
  });
});

test('cleans the owned group when the spawn observer throws', async () => {
  await fixtureRun(async (_fixture, input, checkDir) => {
    let childPid: number | undefined;
    const observerFailure = writeChecker(
      checkDir,
      'observer-failure.mjs',
      'setInterval(() => {}, 1_000);',
    );
    const result = await runExecutableCheck(
      observerFailure,
      contextFor(input, join(checkDir, 'observer-failure'), undefined, {
        onSpawn: (child) => {
          childPid = child.pid;
          throw new Error('observer failed');
        },
      }),
    );
    expect(result.status).toBe('errored');
    expect(result.cleanup_complete).toBe(true);
    expect(childPid).toBeDefined();
    expect(pidIsAlive(childPid as number)).toBe(false);
  });
});

test('requires the executable to match its frozen implementation digest', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const checker = writeChecker(
      fixture.root,
      'pinned.mjs',
      validResult(input),
    );
    const expected = hash(readFileSync(checker));
    const first = await runExecutableCheck(
      checker,
      contextFor(input, checkDir, undefined, {
        expectedImplementation: { path: checker, sha256: expected },
      }),
    );
    expect(first.status).toBe('completed');
    writeFileSync(checker, `${readFileSync(checker, 'utf8')}\n// changed\n`);
    const second = await runExecutableCheck(
      checker,
      contextFor(input, join(fixture.root, 'changed-check'), undefined, {
        expectedImplementation: { path: checker, sha256: expected },
      }),
    );
    expect(second.status).toBe('errored');
    expect(second.error).toMatch(/hash|digest|implementation/i);
  });
});

test('runOwnedProcess never starts on an already cancelled signal', async () => {
  await fixtureRun(async (_fixture, input, checkDir) => {
    const controller = new AbortController();
    controller.abort();
    const checker = writeChecker(
      checkDir,
      'should-not-run.mjs',
      "throw new Error('started');",
    );
    const result = await runExecutableCheck(
      checker,
      contextFor(input, join(checkDir, 'pre-cancelled'), controller.signal),
    );
    expect(result.status).toBe('cancelled');
    expect(result.cleanup_complete).toBe(true);
  });
});

test('returns a bounded failure when cleanup fails before leader observation', async () => {
  await fixtureRun(async (_fixture, _input, checkDir) => {
    const controller = new AbortController();
    let fakeChild: ChildProcess | undefined;
    const runtime = {
      platform: 'linux' as const,
      spawn: () => {
        const child = new EventEmitter() as ChildProcess;
        Object.defineProperty(child, 'pid', { value: 91_337 });
        fakeChild = child;
        return child;
      },
      kill: (_pid: number, signal: NodeJS.Signals | number) => {
        if (signal === 0) return true;
        const error = new Error('signal denied') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      },
    };
    const resultPromise = runOwnedProcessWithTestRuntime(
      {
        executable: '/fixture/checker',
        argv: [],
        cwd: checkDir,
        env: {},
        stdoutPath: join(checkDir, 'stdout.log'),
        stderrPath: join(checkDir, 'stderr.log'),
        deadlineAtMs: Date.now() + 5_000,
        signal: controller.signal,
      },
      runtime,
    );
    setTimeout(() => controller.abort(), 10);
    const timeoutMarker = Symbol('test-timeout');
    const outcome = await Promise.race([
      resultPromise,
      new Promise<typeof timeoutMarker>((resolvePromise) =>
        setTimeout(() => resolvePromise(timeoutMarker), 1_200),
      ),
    ]);
    if (outcome === timeoutMarker) fakeChild?.emit('exit', null, null);
    const result = outcome === timeoutMarker ? await resultPromise : outcome;
    expect(outcome).not.toBe(timeoutMarker);
    expect(result.stop).toBe('cancelled');
    expect(result.cleanup_complete).toBe(false);
    expect(result.code).toBeNull();
    expect(result.signal).toBeNull();
  });
});

test('keeps deadline ownership through resistant descendant cleanup', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const launcher = writeChecker(
      fixture.root,
      'deadline-during-cleanup.mjs',
      termResistantLauncher(),
    );
    const timedInput = { ...input, deadline_at_ms: Date.now() + 1_000 };
    const result = await runExecutableCheck(
      launcher,
      contextFor(timedInput, join(checkDir, 'deadline-during-cleanup')),
    );
    expect(result.status).toBe('timed_out');
    expect(result.result).toBeNull();
    expect(result.cleanup_complete).toBe(true);
    const pid = Number(
      readFileSync(
        join(checkDir, 'deadline-during-cleanup', 'artifacts', 'child.pid'),
        'utf8',
      ),
    );
    expect(pidIsAlive(pid)).toBe(false);
  });
});

test('keeps cancellation ownership through resistant descendant cleanup', async () => {
  await fixtureRun(async (fixture, input, checkDir) => {
    const launcher = writeChecker(
      fixture.root,
      'cancel-during-cleanup.mjs',
      termResistantLauncher(),
    );
    const controller = new AbortController();
    const result = await runExecutableCheck(
      launcher,
      contextFor(
        input,
        join(checkDir, 'cancel-during-cleanup'),
        controller.signal,
        {
          onSpawn: (child) => {
            child.once('exit', () => {
              setTimeout(() => controller.abort(), 15);
            });
          },
        },
      ),
    );
    expect(result.status).toBe('cancelled');
    expect(result.result).toBeNull();
    expect(result.cleanup_complete).toBe(true);
    const pid = Number(
      readFileSync(
        join(checkDir, 'cancel-during-cleanup', 'artifacts', 'child.pid'),
        'utf8',
      ),
    );
    expect(pidIsAlive(pid)).toBe(false);
  });
});
