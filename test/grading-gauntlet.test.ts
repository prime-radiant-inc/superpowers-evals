import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CheckerInput } from '../src/contracts/grading.ts';
import { inventoryLogicalEvidence } from '../src/grading/files.ts';
import {
  requireAssessmentContract,
  runGauntletCheck,
} from '../src/grading/gauntlet.ts';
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
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const mode = process.env.FAKE_MODE ?? 'fail';
appendFileSync('calls.jsonl', JSON.stringify({ command: process.argv[2] ?? null, args: process.argv.slice(3), hasProviderKey: process.env.ANTHROPIC_API_KEY !== undefined }) + '\\n');
if (process.argv[2] === 'assess-contract') {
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
writeFileSync(join(out, 'run.jsonl'), JSON.stringify({ type: 'llm_request', turn: 1, assessment_request_id: '001' }) + '\\n' + JSON.stringify({ type: 'llm_response', turn: 1, assessment_request_id: '001' }) + '\\n' + JSON.stringify({ type: 'run_end', usage: { turns: 1 } }) + '\\n');
writeFileSync(join(out, 'assessment-attempts.jsonl'), JSON.stringify({ schema_version: 1, event: 'admission', assessment_request_id: '001', assessment_attempt_id: '001', timestamp_ms: 100, outcome: 'admitted', provider: 'anthropic', model: 'offline' }) + '\\n' + JSON.stringify({ schema_version: 1, event: 'settlement', assessment_request_id: '001', assessment_attempt_id: '001', timestamp_ms: 110, outcome: 'response', usage: mode === 'incomplete-usage' ? 'not_returned' : 'recorded', ...(mode === 'incomplete-usage' ? { usage_unavailable: 'api_error' } : {}), accounting_failure: false, capture: 'disabled' }) + '\\n');
if (mode !== 'incomplete-usage') writeFileSync(join(out, 'usage.jsonl'), JSON.stringify({ type: 'obol.usage', v: '2026-06-08', provider: 'anthropic', model: 'offline', assessment_attempt_id: '001', assessment_request_id: '001', usage: { input_tokens: 12, output_tokens: 5 } }) + '\\n');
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

function env(mode: string): Record<string, string> {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: '/tmp',
    FAKE_MODE: mode,
    ANTHROPIC_API_KEY: 'probe-must-not-see-this',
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
