import { expect, test } from 'bun:test';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { GradeRecord } from '../src/contracts/grading.ts';
import { inventoryFiles } from '../src/grading/files.ts';
import { createGradingFixture } from './grading-fixture.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'index.ts');

async function waitFor(
  predicate: () => boolean,
  label: string,
  child?: ChildProcess,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (
      child !== undefined &&
      (child.exitCode !== null || child.signalCode !== null)
    ) {
      throw new Error(`${label}: CLI exited before readiness`);
    }
    if (Date.now() >= deadline) throw new Error(`${label}: timed out`);
    await Bun.sleep(10);
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function settledExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('grading CLI did not settle after cancellation'));
    }, 15_000);
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });
}

function gradeRecords(root: string): GradeRecord[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(
      (entry) =>
        JSON.parse(
          readFileSync(join(root, entry.name, 'grade.json'), 'utf8'),
        ) as GradeRecord,
    );
}

for (const [signal, expectedCode] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  test(`local grade CLI settles and publishes before returning ${expectedCode} for ${signal}`, async () => {
    const fixture = createGradingFixture();
    let cli: ChildProcess | undefined;
    try {
      const sourceBefore = inventoryFiles(fixture.runDir);
      const prior = spawnSync(
        'bun',
        [
          CLI,
          'grade',
          fixture.runDir,
          '--grader',
          fixture.recipePath,
          '--grades-root',
          fixture.gradesRoot,
          '--credentials-file',
          join(fixture.root, 'missing-credentials.yaml'),
        ],
        { encoding: 'utf8' },
      );
      expect(prior.status).toBe(0);
      const [priorDir] = readdirSync(fixture.gradesRoot, {
        withFileTypes: true,
      }).filter((entry) => entry.isDirectory());
      if (priorDir === undefined) throw new Error('prior grade was not stored');
      const priorPath = join(fixture.gradesRoot, priorDir.name);
      const priorBefore = inventoryFiles(priorPath);

      const readyPath = join(fixture.root, `${signal}.ready`);
      const descendantPath = join(fixture.root, `${signal}.descendant.pid`);
      writeFileSync(
        fixture.checkerPath,
        [
          '#!/usr/bin/env bun',
          "import { spawn } from 'node:child_process';",
          'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
          "const child = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: ['ignore', 'ignore', 'ignore'] });",
          'if (child.pid === undefined) process.exit(3);',
          'await Bun.write(input.config.descendant_pid_path, String(child.pid));',
          "await Bun.write(input.config.ready_path, 'ready');",
          "process.on('SIGINT', () => {});",
          "process.on('SIGTERM', () => {});",
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
      );
      chmodSync(fixture.checkerPath, 0o755);
      writeFileSync(
        fixture.recipePath,
        [
          'schema_version: 1',
          'name: signal-grader',
          `rubric: ${fixture.rubricPath}`,
          'checks:',
          '  - id: check-001',
          `    checker: ${fixture.checkerPath}`,
          '    criteria: [criterion-001, criterion-002]',
          '    timeout_seconds: 60',
          '    config:',
          `      ready_path: ${JSON.stringify(readyPath)}`,
          `      descendant_pid_path: ${JSON.stringify(descendantPath)}`,
          '',
        ].join('\n'),
      );

      cli = spawn(
        'bun',
        [
          CLI,
          'grade',
          fixture.runDir,
          '--grader',
          fixture.recipePath,
          '--grades-root',
          fixture.gradesRoot,
          '--credentials-file',
          join(fixture.root, 'missing-credentials.yaml'),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      await waitFor(() => existsSync(readyPath), `${signal} readiness`, cli);
      expect(existsSync(descendantPath)).toBe(true);
      const descendantPid = Number(readFileSync(descendantPath, 'utf8'));
      expect(processExists(descendantPid)).toBe(true);

      if (cli.pid === undefined) throw new Error('grading CLI has no pid');
      process.kill(cli.pid, signal);
      const exit = await settledExit(cli);
      cli = undefined;

      expect(exit).toEqual({ code: expectedCode, signal: null });
      await waitFor(
        () => !processExists(descendantPid),
        `${signal} descendant settlement`,
      );
      const grades = gradeRecords(fixture.gradesRoot);
      expect(grades).toHaveLength(2);
      expect(grades.map((grade) => grade.status).sort()).toEqual([
        'cancelled',
        'completed',
      ]);
      const cancelled = grades.find((grade) => grade.status === 'cancelled');
      expect(cancelled?.checks[0]?.status).toBe('cancelled');
      expect(cancelled?.checks[0]?.cleanup_complete).toBe(true);
      expect(inventoryFiles(priorPath)).toEqual(priorBefore);
      expect(inventoryFiles(fixture.runDir)).toEqual(sourceBefore);
    } finally {
      if (cli?.pid !== undefined && processExists(cli.pid)) {
        cli.kill('SIGKILL');
        await settledExit(cli).catch(() => undefined);
      }
      fixture.cleanup();
    }
  });
}
