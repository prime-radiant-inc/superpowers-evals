import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { CheckerInput } from '../src/contracts/grading.ts';
import { inventoryLogicalEvidence } from '../src/grading/files.ts';
import type { RoleRecordStore } from '../src/grading/gauntlet.ts';
import {
  requireAssessmentContract,
  resolveGauntletLauncher,
  runGauntletCheck,
} from '../src/grading/gauntlet.ts';
import { readAssessmentAccounting } from '../src/grading/gauntlet-accounting.ts';
import { parseRubric } from '../src/grading/rubric.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const rubricText = [
  '---',
  'id: retained-card',
  'title: Retained card',
  'status: ready',
  '---',
  '',
  'Inspect the retained output.',
  '',
  '## Acceptance Criteria',
  '- The review identifies the known defect',
  '',
].join('\n');

function writeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'gauntlet-adapter-'));
  roots.push(root);
  const evidenceRoot = join(root, 'evidence');
  const checkDir = join(root, 'check');
  mkdirSync(join(evidenceRoot, 'output'), { recursive: true });
  mkdirSync(checkDir, { recursive: true });
  writeFileSync(
    join(evidenceRoot, 'output', 'review.txt'),
    'Known defect identified\n',
  );
  writeFileSync(
    join(evidenceRoot, 'index.json'),
    JSON.stringify({ files: ['output/review.txt'] }),
  );
  const rubricPath = join(root, 'rubric.md');
  writeFileSync(rubricPath, rubricText);
  const binary = join(root, 'fake-gauntlet.mjs');
  writeFileSync(
    binary,
    `#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const mode = process.env.FAKE_MODE ?? 'fail';
appendFileSync('calls.jsonl', JSON.stringify({ command: process.argv[2] ?? null, args: process.argv.slice(3), hasProviderKey: process.env.ANTHROPIC_API_KEY !== undefined }) + '\\n');
if (process.argv[2] === 'assess-contract') {
  if (mode === 'mutate-probe') {
    const replacement = join(dirname(process.argv[1]), 'replacement.mjs');
    const self = process.argv[1];
    if (self !== undefined) copyFileSync(replacement, self);
  }
  if (mode === 'probe-descendant') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    writeFileSync('probe-child.pid', String(child.pid));
  }
  if (mode === 'slow-contract')
    await new Promise((resolve) => setTimeout(resolve, 100));
  if (mode === 'old-contract') process.stdout.write(JSON.stringify({ schema_version: 0, structured_criteria: false }));
  else process.stdout.write(JSON.stringify({ schema_version: 1, structured_criteria: true }));
  process.exit(mode === 'bad-contract' ? 1 : 0);
}
if (process.argv[2] !== 'assess') process.exit(2);
const args = process.argv.slice(3);
const out = args[args.indexOf('--out') + 1];
const rubricPath = args[0];
const runId = basename(out);
const cardId = readFileSync(rubricPath, 'utf8').match(/^id:\\s*(.+)$/m)?.[1]?.trim() ?? '';
mkdirSync(out, { recursive: true });
const ownedDeadline = args[args.indexOf('--hard-deadline-at-ms') + 1];
if (mode === 'slow-contract' && ownedDeadline !== undefined)
  writeFileSync(join(out, 'owned-deadline-at-ms'), ownedDeadline);
if (mode === 'provider-auth' || mode === 'provider-billing') {
  const provider = mode === 'provider-auth'
    ? { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }
    : { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } };
  writeFileSync(join(out, 'run.jsonl'), JSON.stringify({ type: 'run_error', error: { message: '401 ' + JSON.stringify(provider) } }) + '\\n');
  writeFileSync(join(out, 'assessment-completion.json'), JSON.stringify({ schema_version: 1, run_id: runId, status: 'errored', reason: 'provider rejected assessment', terminal_at: new Date().toISOString(), accepted_report_sha256: null }));
  process.exit(1);
}
writeFileSync(join(out, 'run.jsonl'), JSON.stringify({ type: 'llm_request', turn: 1, assessment_request_id: '001' }) + '\\n' + JSON.stringify({ type: 'llm_response', turn: 1, assessment_request_id: '001' }) + '\\n' + JSON.stringify({ type: 'run_end', usage: { turns: 1 } }) + '\\n');
writeFileSync(join(out, 'assessment-attempts.jsonl'), JSON.stringify({ schema_version: 1, event: 'admission', assessment_request_id: '001', assessment_attempt_id: '001', timestamp_ms: 100, outcome: 'admitted', provider: 'anthropic', model: 'anthropic.claude-sonnet-5' }) + '\\n' + JSON.stringify({ schema_version: 1, event: 'settlement', assessment_request_id: '001', assessment_attempt_id: '001', timestamp_ms: 110, outcome: 'response', usage: mode === 'incomplete-usage' ? 'not_returned' : 'recorded', ...(mode === 'incomplete-usage' ? { usage_unavailable: 'api_error' } : {}), accounting_failure: false, capture: 'disabled' }) + '\\n');
if (mode !== 'incomplete-usage') writeFileSync(join(out, 'usage.jsonl'), JSON.stringify({ type: 'obol.usage', v: '2026-06-08', provider: 'anthropic', model: 'anthropic.claude-sonnet-5', assessment_attempt_id: '001', assessment_request_id: '001', usage: { input_tokens: 12, output_tokens: 5 } }) + '\\n');
const status = mode === 'fail' ? 'fail' : 'pass';
const verdict = mode === 'fail' ? 'fail' : 'pass';
const row = { criterion: 'The review identifies the known defect', verdict, evidence: 'output/review.txt', observation: mode === 'fail' ? 'Required finding omitted' : 'Required finding is present', basis: 'Compared the retained review with the criterion', limitations: 'Only the retained review was available', references: ['output/review.txt'] };
const result = mode === 'malformed' ? { runId, scenario: cardId, status, summary: 'Malformed', reasoning: 'Malformed', criteria: [{ verdict }] } : { schemaVersion: 5, runId, scenario: cardId, status, summary: 'Assessed', reasoning: 'Retained evidence', criteria: [row], observations: [], evidence: { screenshots: [], log: 'assessment.log' }, duration_ms: 1, usage: { inputTokens: 12, outputTokens: 5, turns: 1 } };
const bytes = JSON.stringify(result);
writeFileSync(join(out, 'result.json'), bytes);
const completionStatus = mode === 'timeout' ? 'timed_out' : 'completed';
writeFileSync(join(out, 'assessment-completion.json'), JSON.stringify({ schema_version: 1, run_id: runId, status: completionStatus, reason: 'Accepted report', terminal_at: new Date().toISOString(), accepted_report_sha256: completionStatus === 'completed' ? createHash('sha256').update(bytes).digest('hex') : null }));
if (mode === 'timeout') setTimeout(() => process.exit(1), 700);
else process.exit(status === 'pass' ? 0 : 1);
`,
    { mode: 0o755 },
  );
  chmodSync(binary, 0o755);
  const rubric = parseRubric(rubricText);
  const inventory = inventoryLogicalEvidence(evidenceRoot);
  const input = (id: string): CheckerInput => ({
    schema_version: 1,
    invocation_id: id,
    check_id: 'check-001',
    evidence_root: evidenceRoot,
    inventory,
    rubric_sha256: rubric.sha256,
    criteria: rubric.criteria,
    config: {},
    connection: { model: 'offline', api: 'anthropic', endpoint: null },
    deadline_at_ms: Date.now() + 7_000,
  });
  return { root, binary, rubric, checkDir, evidenceRoot, input };
}

function writeAccountingFixture(
  root: string,
  models: readonly string[],
): { outDir: string; scratchDir: string } {
  const outDir = join(root, `accounting-${models.length}`);
  const scratchDir = join(root, `accounting-scratch-${models.length}`);
  mkdirSync(outDir, { recursive: true });
  const logical = [
    { type: 'llm_request', turn: 1, assessment_request_id: '001' },
    { type: 'llm_response', turn: 1, assessment_request_id: '001' },
    { type: 'run_end', usage: { turns: 1 } },
  ];
  const attempts: unknown[] = [];
  const usage: unknown[] = [];
  for (const [index, model] of models.entries()) {
    const attempt = String(index + 1).padStart(3, '0');
    const identity = {
      assessment_request_id: '001',
      assessment_attempt_id: attempt,
    };
    attempts.push({
      schema_version: 1,
      event: 'admission',
      ...identity,
      timestamp_ms: 100 + index,
      outcome: 'admitted',
      provider: 'anthropic',
      model,
    });
    attempts.push({
      schema_version: 1,
      event: 'settlement',
      ...identity,
      timestamp_ms: 110 + index,
      outcome: 'response',
      usage: 'recorded',
      accounting_failure: false,
      capture: 'disabled',
    });
    usage.push({
      type: 'obol.usage',
      v: '2026-06-08',
      provider: 'anthropic',
      model,
      ...identity,
      usage: { input_tokens: 12, output_tokens: 5 },
    });
  }
  const lines = (rows: readonly unknown[]) =>
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  writeFileSync(join(outDir, 'run.jsonl'), lines(logical));
  writeFileSync(join(outDir, 'assessment-attempts.jsonl'), lines(attempts));
  writeFileSync(join(outDir, 'usage.jsonl'), lines(usage));
  return { outDir, scratchDir };
}

function env(mode: string): Record<string, string> {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: '/tmp',
    FAKE_MODE: mode,
    ANTHROPIC_API_KEY: 'probe-must-not-see-this',
  };
}

function runProbeFault(
  fixture: ReturnType<typeof writeFixture>,
  mode: 'diagnostic' | 'scratch',
): { status: string; cleanupComplete: boolean; error: string | null } {
  const payload = {
    binary: fixture.binary,
    checkDir: join(fixture.checkDir, `fault-${mode}`),
    evidenceRoot: fixture.evidenceRoot,
    env: env('fail'),
    rubric: fixture.rubric,
  };
  const source = `
import { mock } from 'bun:test';
import * as fs from 'node:fs';

const mode = ${JSON.stringify(mode)};
const fixture = ${JSON.stringify(payload)};
const realFs = { ...fs };
mock.module('./src/grading/process.ts', () => ({
  runOwnedProcess: async (args) => {
    if (mode === 'scratch') {
      realFs.writeFileSync(
        args.stdoutPath,
        JSON.stringify({ schema_version: 1, structured_criteria: true }),
      );
      realFs.writeFileSync(args.stderrPath, '');
    }
    return {
      code: 0,
      signal: null,
      stop: null,
      cleanup_complete: false,
    };
  },
}));
if (mode === 'scratch') {
  mock.module('node:fs', () => ({
    ...realFs,
    rmSync(path, options) {
      if (String(path).includes('quorum-assessment-contract-'))
        throw new Error('injected scratch cleanup failure');
      return realFs.rmSync(path, options);
    },
  }));
}
const { runGauntletCheck } = await import('./src/grading/gauntlet.ts');
const { inventoryLogicalEvidence } = await import('./src/grading/files.ts');
const { parseRubric } = await import('./src/grading/rubric.ts');
const rubric = parseRubric(fixture.rubric.raw);
const execution = await runGauntletCheck({
  binary: fixture.binary,
  rubric,
  context: {
    input: {
      schema_version: 1,
      invocation_id: 'fault-' + mode,
      check_id: 'check-001',
      evidence_root: fixture.evidenceRoot,
      inventory: inventoryLogicalEvidence(fixture.evidenceRoot),
      rubric_sha256: rubric.sha256,
      criteria: rubric.criteria,
      config: {},
      connection: { model: 'offline', api: 'anthropic', endpoint: null },
      deadline_at_ms: Date.now() + 7_000,
    },
    checkDir: fixture.checkDir,
    env: fixture.env,
    signal: new AbortController().signal,
  },
});
process.stdout.write(JSON.stringify({
  status: execution.status,
  cleanupComplete: execution.cleanup_complete,
  error: execution.error,
}));
`;
  const child = spawnSync(process.execPath, ['--eval', source], {
    cwd: resolve(import.meta.dir, '..'),
    encoding: 'utf8',
  });
  if (child.status !== 0)
    throw new Error(`probe fault child failed: ${child.stderr}`);
  return JSON.parse(child.stdout) as {
    status: string;
    cleanupComplete: boolean;
    error: string | null;
  };
}

test('accepts a structured semantic fail with exit 1 and preserves raw files', async () => {
  const f = writeFixture();
  const execution = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('invocation-001'),
      checkDir: f.checkDir,
      env: env('fail'),
      signal: new AbortController().signal,
    },
  });
  expect(execution.status).toBe('completed');
  expect(execution.result?.criteria[0]).toMatchObject({
    criterion_id: 'criterion-001',
    verdict: 'fail',
    observation: 'Required finding omitted',
    evidence: [{ kind: 'input', path: 'output/review.txt' }],
  });
  expect(execution.gauntlet?.status).toBe('fail');
  expect(execution.accounting.reconciliation?.reportEligible).toBe(true);
  expect(execution.accounting.usage.complete).toBe(true);
  expect(execution.artifacts.map((file) => file.path)).toEqual([
    'assessment-attempts.jsonl',
    'assessment-completion.json',
    'result.json',
    'run.jsonl',
    'usage.jsonl',
  ]);
  expect(execution.role.process_exit).toEqual({ code: 1, signal: null });
  const calls = readFileSync(join(f.checkDir, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(calls.map((call) => call.command)).toEqual([
    'assess-contract',
    'assess',
  ]);
  expect(
    calls
      .filter((call) => call.command === 'assess-contract')
      .every((call) => call.hasProviderKey === false),
  ).toBe(true);
});

test('exposes a typed stop cause for settled provider authentication errors', async () => {
  const f = writeFixture();
  const execution = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('invocation-provider-auth'),
      checkDir: f.checkDir,
      env: env('provider-auth'),
      signal: new AbortController().signal,
    },
  });
  expect(execution.status).toBe('errored');
  expect(execution.stopCause).toBe('authentication');
  expect(execution.error).toContain('provider rejected assessment');
});

test('exposes a typed stop cause for settled provider billing errors', async () => {
  const f = writeFixture();
  const execution = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('invocation-provider-billing'),
      checkDir: f.checkDir,
      env: env('provider-billing'),
      signal: new AbortController().signal,
    },
  });
  expect(execution.status).toBe('errored');
  expect(execution.stopCause).toBe('billing');
  expect(execution.error).toContain('provider rejected assessment');
});

for (const [label, models] of [
  ['wholly unpriced', ['offline']],
  ['mixed priced and unpriced', ['anthropic.claude-sonnet-5', 'offline']],
] as const)
  test(`${label} usage keeps known spend but is not complete pricing`, async () => {
    const f = writeFixture();
    const accountingFixture = writeAccountingFixture(f.root, models);
    const accounting = await readAssessmentAccounting(
      accountingFixture.outDir,
      true,
      accountingFixture.scratchDir,
    );
    expect(accounting.reconciliation?.reportEligible).toBe(true);
    expect(accounting.reconciliation?.complete).toBe(true);
    expect(accounting.usage.value).not.toBeNull();
    expect(accounting.usage.complete).toBe(false);
    expect(accounting.usage.value?.unpriced_models).toContain('offline');
    if (label === 'mixed priced and unpriced')
      expect(accounting.usage.value?.est_cost_usd).toBeGreaterThan(0);
    else expect(accounting.usage.value?.est_cost_usd).toBeNull();
  });

test('allocates distinct assessment run identities for successive checks', async () => {
  const f = writeFixture();
  const first = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('invocation-001'),
      checkDir: join(f.checkDir, 'first'),
      env: env('pass'),
      signal: new AbortController().signal,
    },
  });
  const second = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('invocation-002'),
      checkDir: join(f.checkDir, 'second'),
      env: env('pass'),
      signal: new AbortController().signal,
    },
  });
  expect(first.status).toBe('completed');
  expect(second.status).toBe('completed');
  expect(first.role.out_dir).not.toBe(second.role.out_dir);
  expect(basename(first.role.out_dir)).toMatch(
    /^retained-card_\d{8}T\d{6}Z_[a-z0-9]{4}$/,
  );
  expect(basename(second.role.out_dir)).toMatch(
    /^retained-card_\d{8}T\d{6}Z_[a-z0-9]{4}$/,
  );
});

test('initial compatibility preserves the original role output outside the check directory', async () => {
  const f = writeFixture();
  const runId = 'retained-card_20260915T000000Z_abcd';
  const roleOutDir = `gauntlet-agent/results/${runId}`;
  const originalOutputDir = join(f.root, 'original-run', roleOutDir);
  let role: ReturnType<RoleRecordStore['read']> = {
    out_dir: roleOutDir,
    model: 'agent=original-model',
    started_at: null,
    finished_at: null,
    process_exit: null,
    stop_cause: null,
  };
  const roleStore: RoleRecordStore = {
    read: () => role,
    write: (next) => {
      role = next;
    },
  };
  const checkDir = join(f.checkDir, 'initial-compatibility');
  const execution = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('initial-compatibility'),
      checkDir,
      env: env('fail'),
      signal: new AbortController().signal,
    },
    roleStore,
    outputDir: originalOutputDir,
    initialAllocation: true,
  });

  expect(execution.status).toBe('completed');
  expect(execution.role.out_dir).toBe(roleOutDir);
  expect(role.out_dir).toBe(roleOutDir);
  expect(execution.artifacts.map((file) => file.path)).toEqual([
    'assessment-attempts.jsonl',
    'assessment-completion.json',
    'result.json',
    'run.jsonl',
    'usage.jsonl',
  ]);
  expect(existsSync(join(originalOutputDir, 'result.json'))).toBe(true);
  expect(existsSync(join(checkDir, roleOutDir, 'result.json'))).toBe(false);
});

test('initial compatibility aligns the advertised deadline with owned hard deadline after delayed preparation', async () => {
  const f = writeFixture();
  const runId = 'retained-card_20260915T000000Z_abcd';
  const roleOutDir = `gauntlet-agent/results/${runId}`;
  const originalOutputDir = join(f.root, 'original-run', roleOutDir);
  let role: ReturnType<RoleRecordStore['read']> = {
    out_dir: roleOutDir,
    model: 'agent=original-model',
    started_at: null,
    finished_at: null,
    process_exit: null,
    stop_cause: null,
  };
  const roleStore: RoleRecordStore = {
    read: () => role,
    write: (next) => {
      role = next;
    },
  };
  const input = f.input('initial-deadline');
  const checkDir = join(f.checkDir, 'initial-deadline');
  const execution = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input,
      checkDir,
      env: env('slow-contract'),
      signal: new AbortController().signal,
    },
    roleStore,
    outputDir: originalOutputDir,
    initialAllocation: true,
    deadlineMs: 7_000,
    maxTime: '7s',
  });

  expect(execution.status).toBe('completed');
  expect(
    Number(
      readFileSync(join(originalOutputDir, 'owned-deadline-at-ms'), 'utf8'),
    ),
  ).toBe(input.deadline_at_ms);
  expect(
    JSON.parse(readFileSync(join(checkDir, 'input.json'), 'utf8'))
      .deadline_at_ms,
  ).toBe(input.deadline_at_ms);
});

test('old contract refuses before assessment launch', async () => {
  const f = writeFixture();
  await expect(
    requireAssessmentContract(f.binary, env('old-contract'), f.checkDir),
  ).rejects.toThrow(/contract|version|structured/i);
  const calls = readFileSync(join(f.checkDir, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(calls.map((call) => call.command)).toEqual(['assess-contract']);
});

test('resolves a bare launcher against the supplied PATH and binds its identity', async () => {
  const f = writeFixture();
  const source = readFileSync(f.binary);
  const execution = await runGauntletCheck({
    binary: basename(f.binary),
    rubric: f.rubric,
    context: {
      input: f.input('invocation-path'),
      checkDir: f.checkDir,
      env: {
        ...env('fail'),
        PATH: `${dirname(f.binary)}:${dirname(process.execPath)}:/usr/bin:/bin`,
      },
      expectedImplementation: {
        path: f.binary,
        sha256: createHash('sha256').update(source).digest('hex'),
      },
      signal: new AbortController().signal,
    },
  });
  expect(execution.status).toBe('completed');
  expect(execution.role.process_exit).toEqual({ code: 1, signal: null });
});

test('canonicalizes the first bun-link-style PATH symlink launcher', async () => {
  const f = writeFixture();
  const binDir = join(f.root, 'bin');
  mkdirSync(binDir);
  symlinkSync(f.binary, join(binDir, 'gauntlet'));
  const runtimeEnv = {
    ...env('fail'),
    PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  expect(resolveGauntletLauncher('gauntlet', runtimeEnv, f.checkDir)).toBe(
    f.binary,
  );
  const source = readFileSync(f.binary);
  const execution = await runGauntletCheck({
    binary: 'gauntlet',
    rubric: f.rubric,
    context: {
      input: f.input('invocation-bun-link'),
      checkDir: f.checkDir,
      env: runtimeEnv,
      expectedImplementation: {
        path: f.binary,
        sha256: createHash('sha256').update(source).digest('hex'),
      },
      signal: new AbortController().signal,
    },
  });
  expect(execution.status).toBe('completed');
  expect(execution.role.process_exit).toEqual({ code: 1, signal: null });
});

test('revalidates the frozen launcher after the asynchronous contract probe', async () => {
  const f = writeFixture();
  writeFileSync(
    join(f.root, 'replacement.mjs'),
    '#!/usr/bin/env bun\nprocess.exit(42);\n',
    { mode: 0o755 },
  );
  const source = readFileSync(f.binary);
  const execution = await runGauntletCheck({
    binary: f.binary,
    rubric: f.rubric,
    context: {
      input: f.input('invocation-mutation'),
      checkDir: f.checkDir,
      env: env('mutate-probe'),
      expectedImplementation: {
        path: f.binary,
        sha256: createHash('sha256').update(source).digest('hex'),
      },
      signal: new AbortController().signal,
    },
  });
  expect(execution.status).toBe('errored');
  expect(execution.error).toContain('digest');
  const calls = readFileSync(join(f.checkDir, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(calls.map((call) => call.command)).toEqual(['assess-contract']);
});

test('owned contract probing settles a descendant that retains the probe descriptors', async () => {
  const f = writeFixture();
  let pid: number | undefined;
  try {
    await expect(
      requireAssessmentContract(f.binary, env('probe-descendant'), f.checkDir),
    ).resolves.toBeUndefined();
    const childPid = Number(
      readFileSync(join(f.checkDir, 'probe-child.pid'), 'utf8'),
    );
    pid = childPid;
    expect(() => process.kill(childPid, 0)).toThrow();
  } finally {
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* The owned probe already settled the fixture child. */
      }
    }
  }
});

for (const mode of ['diagnostic', 'scratch'] as const)
  test(`preserves owned probe cleanup failure through ${mode} failure`, () => {
    const f = writeFixture();
    const result = runProbeFault(f, mode);
    expect(result.status).toBe('errored');
    expect(result.cleanupComplete).toBe(false);
    expect(result.error).toContain('cleanup');
    expect(result.error).toContain(
      mode === 'diagnostic'
        ? 'diagnostics unavailable'
        : 'probe scratch cleanup failed',
    );
  });

for (const mode of ['malformed', 'timeout', 'incomplete-usage'] as const)
  test(`${mode} preserves an operational disposition and raw producer output`, async () => {
    const f = writeFixture();
    const execution = await runGauntletCheck({
      binary: f.binary,
      rubric: f.rubric,
      context: {
        input: f.input('invocation-001'),
        checkDir: f.checkDir,
        env: env(mode),
        signal: new AbortController().signal,
      },
    });
    expect(execution.artifacts.length).toBeGreaterThan(0);
    expect(
      existsSync(join(f.checkDir, execution.role.out_dir, 'result.json')),
    ).toBe(true);
    if (mode === 'timeout') expect(execution.status).toBe('timed_out');
    else if (mode === 'incomplete-usage') {
      expect(execution.status).toBe('completed');
      expect(execution.accounting.usage.complete).toBe(false);
    } else {
      expect(execution.status).toBe('errored');
      expect(execution.result).toBeNull();
    }
  });
