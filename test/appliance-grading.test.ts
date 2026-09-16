import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  CommandOptions,
  CommandResult,
  CommandRunner,
} from '../src/agents/command-runner.ts';
import { createApplianceProgram } from '../src/appliance/cli.ts';
import type { ApplianceGradeRequest } from '../src/appliance/grading.ts';
import {
  buildGradingRequest,
  runGradingJob,
  submitGradingJob,
} from '../src/appliance/grading.ts';
import {
  inspectGradingCoverage,
  readGradingCheckerFacts,
} from '../src/appliance/grading-results.ts';
import { createJob, readJob, updateJob } from '../src/appliance/jobs.ts';
import { acquireMutationLease } from '../src/appliance/locks.ts';
import { cancelJob } from '../src/appliance/process.ts';
import {
  costsPayload,
  showPayload,
  statusPayload,
} from '../src/appliance/summary.ts';
import type { LoadedApplianceStateConfig } from '../src/appliance/types.ts';
import { GradeRecordSchema, type Recipe } from '../src/contracts/grading.ts';

function loaded(): LoadedApplianceStateConfig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-grade-')));
  for (const path of [
    'state/jobs',
    'state/locks',
    'state/provenance',
    'evals/results',
    'superpowers',
    'gauntlet',
  ]) {
    mkdirSync(join(root, path), { recursive: true });
  }
  return {
    configPath: join(root, 'appliance.json'),
    config: {
      root,
      evals: { path: join(root, 'evals'), remote: 'origin', ref: 'main' },
      superpowers: { path: join(root, 'superpowers'), remote: 'origin' },
      gauntlet: { path: join(root, 'gauntlet'), remote: 'origin', ref: 'main' },
      credential_bundle: {
        name: 'blessed',
        path: join(root, 'credentials/blessed'),
      },
      container: {
        name: 'quorum-appliance',
        results_root: join(root, 'evals/results'),
      },
    },
    paths: {
      jobs: join(root, 'state/jobs'),
      locks: join(root, 'state/locks'),
      provenance: join(root, 'state/provenance'),
    },
  };
}

function requestFor(cfg: LoadedApplianceStateConfig): ApplianceGradeRequest {
  const runPath = join(cfg.config.container.results_root, 'run-a');
  const recipePath = join(cfg.config.evals.path, 'recipes/retained.yaml');
  mkdirSync(runPath, { recursive: true });
  mkdirSync(join(cfg.config.evals.path, 'recipes'), { recursive: true });
  const checkerPath = join(cfg.config.evals.path, 'recipes/check-a');
  writeFileSync(checkerPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(checkerPath, 0o700);
  const recipeBytes = [
    'schema_version: 1',
    'name: retained',
    'rubric: retained',
    'checks:',
    '  - id: check-a',
    '    checker: check-a',
    '    criteria: [criterion-a]',
    '    timeout_seconds: 1',
    '',
  ].join('\n');
  writeFileSync(recipePath, recipeBytes, { mode: 0o600 });
  return {
    run_paths: [runPath],
    recipe_path: recipePath,
    recipe_sha256: createHash('sha256').update(recipeBytes).digest('hex'),
    evals_sha: 'b'.repeat(40),
    gauntlet_sha: 'c'.repeat(40),
    grades_root: join(cfg.config.root, 'grades'),
    scope: {
      schemaVersion: 1,
      kind: 'grading',
      agent: null,
      oauth: null,
      checks: [
        {
          check_id: 'check-a',
          credential: null,
          api_key_env: null,
          api: null,
          model: null,
          endpoint: null,
        },
      ],
    },
  };
}

function preflightRunner(
  cfg: LoadedApplianceStateConfig,
  calls: { command: string; args: readonly string[] }[] = [],
): CommandRunner {
  return {
    run(command: string, args: readonly string[]): CommandResult {
      calls.push({ command, args });
      const git = fixtureGitResult(cfg, command, args);
      if (git !== null) {
        return git;
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

function fixtureGitResult(
  cfg: LoadedApplianceStateConfig,
  command: string,
  args: readonly string[],
): CommandResult | null {
  if (command !== 'git') return null;
  const repo = args[1] ?? '';
  if (args.includes('status')) {
    return { status: 0, stdout: '', stderr: '' };
  }
  if (args.includes('cat-file')) {
    const selector = args.at(-1) ?? '';
    const separator = selector.indexOf(':');
    const rel = separator < 0 ? '' : selector.slice(separator + 1);
    const path = join(repo, ...rel.split('/'));
    if (!existsSync(path)) return { status: 1, stdout: '', stderr: '' };
    return { status: 0, stdout: 'blob\n', stderr: '' };
  }
  if (args.includes('rev-parse')) {
    const selector = args.find((arg) => arg.includes(':'));
    if (selector !== undefined) {
      const separator = selector.indexOf(':');
      const rel = selector.slice(separator + 1);
      const path = join(repo, ...rel.split('/'));
      if (!existsSync(path)) return { status: 1, stdout: '', stderr: '' };
      const bytes = readFileSync(path);
      const blob = createHash('sha1')
        .update(`blob ${bytes.byteLength}\0`)
        .update(bytes)
        .digest('hex');
      return { status: 0, stdout: `${blob}\n`, stderr: '' };
    }
    const fill =
      repo === cfg.config.evals.path
        ? 'b'
        : repo === cfg.config.gauntlet.path
          ? 'c'
          : 'd';
    return { status: 0, stdout: `${fill.repeat(40)}\n`, stderr: '' };
  }
  return null;
}

function refusedGrade(gradeId: string, sourcePath: string): unknown {
  return {
    schema_version: 1,
    grade_id: gradeId,
    source: null,
    source_path: sourcePath,
    created_at: '2026-09-15T00:00:00.000Z',
    finished_at: '2026-09-15T00:00:01.000Z',
    status: 'refused',
    request_sha256: 'e'.repeat(64),
    checks: [],
    criteria: [],
    summary: 'indeterminate',
    error: 'retained source was not terminal',
  };
}

function usageValue(cost: number | null) {
  return {
    total_input: 1,
    total_cache_create: 0,
    total_cache_read: 0,
    total_output: 1,
    total_tokens: 2,
    model: 'fixture',
    models: {},
    est_cost_usd: cost,
    unpriced_models: cost === null ? ['fixture'] : [],
    approximations: [],
    pricing_as_of: null,
  };
}

async function gradingCostFixture(
  usage: ReadonlyArray<{ cost: number | null; complete: boolean }>,
): Promise<{
  cfg: LoadedApplianceStateConfig;
  jobId: string;
}> {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  const sourcePath = '/run/quorum/grading-input/source-0/run-a';
  const gradeDir = join(request.grades_root, 'cost-grade');
  mkdirSync(gradeDir, { recursive: true });
  const grade = GradeRecordSchema.parse({
    schema_version: 1,
    grade_id: basename(gradeDir),
    source: {
      key: sourcePath,
      path: sourcePath,
      run_id: 'run-a',
      mode: 'legacy',
    },
    source_path: sourcePath,
    created_at: '2026-09-15T00:00:00.000Z',
    finished_at: '2026-09-15T00:00:01.000Z',
    status: 'completed',
    request_sha256: 'e'.repeat(64),
    checks: usage.map((entry, index) => ({
      check_id: `check-${index + 1}`,
      status: 'errored',
      result: null,
      usage: {
        value: entry.cost === null ? usageValue(null) : usageValue(entry.cost),
        complete: entry.complete,
      },
      accounting_source: 'checker-reported',
      artifacts: [],
      error: 'cost fixture',
      cleanup_complete: true,
    })),
    criteria: [],
    summary: 'indeterminate',
    error: null,
  });
  writeFileSync(
    join(gradeDir, 'grade.json'),
    `${JSON.stringify(grade, null, 2)}\n`,
  );
  updateJob(cfg, job.job_id, (current) => ({
    ...current,
    status: 'done',
    result: { exit_code: 2, summary: 'grading completed' },
    artifacts: { ...current.artifacts, grade_dirs: [gradeDir] },
    grading_dispatch: {
      requested_run_paths: [...request.run_paths],
      container_run_paths: [sourcePath],
      refused_run_paths: [],
      grade_dirs: [gradeDir],
    },
  }));
  return { cfg, jobId: job.job_id };
}

test('grading costs retain partial known estimates and report missing coverage', async () => {
  const mixed = await gradingCostFixture([
    { cost: 3, complete: false },
    { cost: 2, complete: true },
    { cost: null, complete: false },
  ]);
  expect(costsPayload(mixed.cfg, mixed.jobId, true)).toMatchObject({
    aggregate: {
      grading_cost_usd: 5,
      priced: 2,
      unpriced: 2,
    },
  });
  const text = costsPayload(mixed.cfg, mixed.jobId, false);
  expect(text).toContain('known spend $5.000000');
  expect(text).toContain('missing cost coverage 2');
  expect(text).toContain('checks      3');

  const allPartial = await gradingCostFixture([
    { cost: 3, complete: false },
    { cost: 2, complete: false },
  ]);
  expect(costsPayload(allPartial.cfg, allPartial.jobId, true)).toMatchObject({
    aggregate: {
      grading_cost_usd: 5,
      priced: 2,
      unpriced: 2,
    },
  });
  expect(costsPayload(allPartial.cfg, allPartial.jobId, false)).toContain(
    'known spend $5.000000',
  );
});

function mixedRequest(cfg: LoadedApplianceStateConfig): ApplianceGradeRequest {
  const request = requestFor(cfg);
  const second = join(cfg.config.container.results_root, 'run-b');
  mkdirSync(second, { recursive: true });
  return { ...request, run_paths: [...request.run_paths, second] };
}

function markMixedPartial(
  cfg: LoadedApplianceStateConfig,
  jobId: string,
  request: ApplianceGradeRequest,
  gradeDir: string,
): void {
  mkdirSync(gradeDir, { recursive: true });
  writeFileSync(
    join(gradeDir, 'grade.json'),
    `${JSON.stringify(refusedGrade(basename(gradeDir), request.run_paths[0] ?? ''))}\n`,
  );
  updateJob(cfg, jobId, (current) => ({
    ...current,
    status: 'running',
    process: {
      host_pid: process.pid,
      host_pgid: process.pid,
      container_pid: null,
      container_pgid: null,
    },
    artifacts: { ...current.artifacts, grade_dirs: [gradeDir] },
    grading_dispatch: {
      requested_run_paths: [...request.run_paths],
      container_run_paths: ['/run/quorum/grading-input/source-1/run-b'],
      refused_run_paths: [request.run_paths[0] ?? ''],
      grade_dirs: [gradeDir],
    },
  }));
}

test('grading status keeps mixed refusal plus in-flight valid source nonterminal', async () => {
  const cfg = loaded();
  const request = mixedRequest(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  markMixedPartial(
    cfg,
    job.job_id,
    request,
    join(request.grades_root, 'refused'),
  );

  const coverageJob = readJob(cfg, job.job_id);
  const coverage = inspectGradingCoverage({
    root: request.grades_root,
    request,
    dispatch: coverageJob.grading_dispatch,
    gradeDirs: coverageJob.artifacts.grade_dirs ?? [],
  });
  expect(coverage.complete).toBe(false);
  expect(coverage.pending).toEqual([
    '/run/quorum/grading-input/source-1/run-b',
  ]);
  expect(coverage.error).toBeNull();
  const status = statusPayload(cfg, job.job_id);
  expect(status.status).toBe('running');
  expect(status.summary).toMatchObject({ refused: 1 });
});

test('grading cancellation does not settle from a refusal while a valid source is in flight', async () => {
  const cfg = loaded();
  const request = mixedRequest(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  markMixedPartial(
    cfg,
    job.job_id,
    request,
    join(request.grades_root, 'refused'),
  );

  const cancelled = await import('../src/appliance/process.ts').then(
    ({ cancelJob: cancel }) =>
      cancel(
        cfg,
        job.job_id,
        {
          run: () => ({ status: 0, stdout: '', stderr: '' }),
        },
        {
          graceMs: 0,
          pollIntervalMs: 1,
          processKill: () => {},
        },
      ),
  );
  expect(cancelled.status).toBe('lost');
  expect(cancelled.result.summary).toContain('terminal artifact');
});

test('pre-first-grade dispatch remains readable and cancellable', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  updateJob(cfg, job.job_id, (current) => ({
    ...current,
    status: 'running',
    process: {
      host_pid: process.pid,
      host_pgid: process.pid,
      container_pid: null,
      container_pgid: null,
    },
    result: { exit_code: null, summary: 'grading is in flight' },
    artifacts: { ...current.artifacts, grade_dirs: [] },
    grading_dispatch: {
      requested_run_paths: [...request.run_paths],
      container_run_paths: ['/run/quorum/grading-input/source-0/run-a'],
      refused_run_paths: [],
      grade_dirs: [],
    },
  }));

  const persisted = readJob(cfg, job.job_id);
  const coverage = inspectGradingCoverage({
    root: request.grades_root,
    request,
    dispatch: persisted.grading_dispatch,
    gradeDirs: persisted.artifacts.grade_dirs ?? [],
  });
  expect(coverage.complete).toBe(false);
  expect(coverage.pending).toEqual([...request.run_paths]);
  expect(coverage.error).toBeNull();
  expect(statusPayload(cfg, job.job_id)).toMatchObject({
    status: 'running',
    summary: {
      pass: 0,
      fail: 0,
      indeterminate: 0,
      refused: 0,
      cancelled: 0,
      exit_code: null,
    },
  });
  expect(showPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'running',
    grade_dirs: [],
    grades: [],
  });
  expect(costsPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'running',
    grade_dirs: [],
    grades: [],
  });

  const cancelled = await cancelJob(
    cfg,
    job.job_id,
    { run: () => ({ status: 0, stdout: '', stderr: '' }) },
    { graceMs: 0, pollIntervalMs: 1, processKill: () => {} },
  );
  expect(cancelled.status).toBe('lost');
  expect(cancelled.result.summary).toContain('terminal artifact');
});

test('container-side refusal is terminal for state-only readers and cancellation', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  const source = '/run/quorum/grading-input/source-0/run-a';
  const gradeDir = join(request.grades_root, 'container-refused');
  mkdirSync(gradeDir, { recursive: true });
  writeFileSync(
    join(gradeDir, 'grade.json'),
    `${JSON.stringify(refusedGrade(basename(gradeDir), source))}\n`,
  );
  updateJob(cfg, job.job_id, (current) => ({
    ...current,
    status: 'running',
    process: {
      host_pid: process.pid,
      host_pgid: 456,
      container_pid: null,
      container_pgid: null,
    },
    result: { exit_code: 2, summary: 'container-side refusal' },
    artifacts: { ...current.artifacts, grade_dirs: [gradeDir] },
    grading_dispatch: {
      requested_run_paths: [...request.run_paths],
      container_run_paths: [source],
      refused_run_paths: [],
      grade_dirs: [gradeDir],
    },
  }));

  const coverage = inspectGradingCoverage({
    root: request.grades_root,
    request,
    dispatch: readJob(cfg, job.job_id).grading_dispatch,
    gradeDirs: [gradeDir],
  });
  expect(coverage.complete).toBe(true);
  expect(coverage.records).toHaveLength(1);
  expect(coverage.records[0]?.status).toBe('refused');
  expect(statusPayload(cfg, job.job_id)).toMatchObject({
    status: 'done',
    summary: { refused: 1 },
  });
  expect(showPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'done',
    grades: [{ status: 'refused' }],
  });
  expect(costsPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'done',
    exit_code: 2,
    grades: [{ status: 'refused' }],
  });

  const cancelled = await cancelJob(
    cfg,
    job.job_id,
    { run: () => ({ status: 0, stdout: '', stderr: '' }) },
    { graceMs: 0, pollIntervalMs: 1, processKill: () => {} },
  );
  expect(cancelled.status).toBe('done');
  expect(cancelled.result.exit_code).toBe(2);
});

test('mixed host and container refusals remain terminal and readable', async () => {
  const cfg = loaded();
  const request = mixedRequest(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  const hostGradeDir = join(request.grades_root, 'host-refused');
  const containerGradeDir = join(request.grades_root, 'container-refused');
  mkdirSync(hostGradeDir, { recursive: true });
  mkdirSync(containerGradeDir, { recursive: true });
  writeFileSync(
    join(hostGradeDir, 'grade.json'),
    `${JSON.stringify(
      refusedGrade(basename(hostGradeDir), request.run_paths[0] ?? ''),
    )}\n`,
  );
  const containerSource = '/run/quorum/grading-input/source-1/run-b';
  writeFileSync(
    join(containerGradeDir, 'grade.json'),
    `${JSON.stringify(refusedGrade(basename(containerGradeDir), containerSource))}\n`,
  );
  updateJob(cfg, job.job_id, (current) => ({
    ...current,
    status: 'running',
    artifacts: {
      ...current.artifacts,
      grade_dirs: [hostGradeDir, containerGradeDir],
    },
    grading_dispatch: {
      requested_run_paths: [...request.run_paths],
      container_run_paths: [containerSource],
      refused_run_paths: [request.run_paths[0] ?? ''],
      grade_dirs: [hostGradeDir, containerGradeDir],
    },
  }));

  expect(statusPayload(cfg, job.job_id)).toMatchObject({
    status: 'done',
    summary: { refused: 2 },
  });
  expect(showPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'done',
    grades: [{ status: 'refused' }, { status: 'refused' }],
  });
});

test('all container refusals do not require fabricated checker facts', () => {
  const cfg = loaded();
  const root = join(cfg.config.root, 'all-refused-grades');
  const gradeDir = join(root, 'container-refused');
  mkdirSync(gradeDir, { recursive: true });
  writeFileSync(
    join(gradeDir, 'grade.json'),
    `${JSON.stringify(
      refusedGrade(
        basename(gradeDir),
        '/run/quorum/grading-input/source-0/run-a',
      ),
    )}\n`,
  );
  expect(
    readGradingCheckerFacts({
      root,
      gradeDirs: [gradeDir],
      recipe: {
        schema_version: 1,
        name: 'all-refused',
        rubric: 'retained',
        checks: [
          {
            id: 'check-a',
            checker: './check-a',
            criteria: ['criterion-a'],
            timeout_seconds: 1,
          },
        ],
      },
      evalsSha: 'b'.repeat(40),
      gauntletSha: 'c'.repeat(40),
    }),
  ).toEqual([]);
});

test('grading readers reject a symlinked grade directory and mismatched grade identity', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'grade-outside-')));
  const target = join(outside, 'grade-link');
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, 'grade.json'),
    `${JSON.stringify(refusedGrade('grade-link', request.run_paths[0] ?? ''))}\n`,
  );
  const link = join(request.grades_root, 'grade-link');
  mkdirSync(request.grades_root, { recursive: true });
  symlinkSync(target, link, 'dir');
  updateJob(cfg, job.job_id, (current) => ({
    ...current,
    status: 'running',
    process: {
      host_pid: process.pid,
      host_pgid: process.pid,
      container_pid: null,
      container_pgid: null,
    },
    artifacts: { ...current.artifacts, grade_dirs: [link] },
    grading_dispatch: {
      requested_run_paths: [...request.run_paths],
      container_run_paths: ['/run/quorum/grading-input/source-0/run-a'],
      refused_run_paths: [],
      grade_dirs: [link],
    },
  }));

  expect(() => statusPayload(cfg, job.job_id)).toThrow();
});

test('grading admission rejects an ignored checker dependency', () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const runner: CommandRunner = {
    run(command, args) {
      if (command === 'git' && args.includes('status')) {
        return {
          status: 0,
          stdout: '!! recipes/check-a\n',
          stderr: '',
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };

  expect(() =>
    buildGradingRequest({
      loaded: cfg,
      runPaths: request.run_paths,
      recipePath: request.recipe_path,
      evalsSha: request.evals_sha,
      gauntletSha: request.gauntlet_sha,
      runner,
    }),
  ).toThrow('ignored');
});

test('submitGradingJob writes an immutable grade job request before launch', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null, thread: 'thread-a', task: 'task-a' },
    runner: preflightRunner(cfg),
  });

  expect(job.kind).toBe('grade');
  expect(job.artifacts.run_id).toBeNull();
  expect(job.artifacts.batch_id).toBeNull();
  expect(job.artifacts.grade_dirs).toEqual([]);
  expect(job.grading_request).toEqual(request);
  const persisted = JSON.parse(
    readFileSync(join(cfg.paths.jobs, job.job_id, 'job.json'), 'utf8'),
  ) as { kind: string; grading_request: ApplianceGradeRequest };
  expect(persisted.kind).toBe('grade');
  expect(persisted.grading_request).toEqual(request);
});

test('appliance CLI exposes the grade command with run paths and grader recipe', () => {
  const program = createApplianceProgram({
    stdout: () => {},
    stderr: () => {},
  });
  expect(program.commands.some((command) => command.name() === 'grade')).toBe(
    true,
  );
});

test('grade job creation uses the normal job writer and does not create a subject attempt', () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = createJob(cfg, {
    kind: 'grade',
    superpowersRef: 'main',
    argv: [
      'quorum',
      'grade',
      ...request.run_paths,
      '--grader',
      request.recipe_path,
    ],
    requester: { agent: null },
    credentialSelection: null,
    credentialScope: request.scope,
    credentialScopeSourceEvalsSha: request.evals_sha,
    gradingRequest: request,
  });
  expect(job.artifacts.run_id).toBeNull();
  expect(job.artifacts.batch_id).toBeNull();
});

test('runGradingJob persists ordinary container grade references for a deterministic source', async () => {
  const cfg = loaded();
  const lockPath = join(cfg.config.root, 'live-spend.lock.d');
  const workerCfg: LoadedApplianceStateConfig = {
    ...cfg,
    config: { ...cfg.config, live_spend_lock: lockPath },
  };
  const scriptsRoot = join(cfg.config.evals.path, 'scripts');
  mkdirSync(scriptsRoot, { recursive: true });
  const wrapperPath = join(scriptsRoot, 'evals-container');
  writeFileSync(wrapperPath, '#!/bin/sh\n', { mode: 0o700 });
  chmodSync(wrapperPath, 0o700);

  const runPath = join(cfg.config.container.results_root, 'run-worker');
  mkdirSync(join(runPath, 'coding-agent-workdir'), { recursive: true });
  writeFileSync(
    join(runPath, 'verdict.json'),
    `${JSON.stringify({
      schema: 1,
      final: 'pass',
      final_reason: 'fixture terminal run',
      gauntlet: null,
      checks: [],
      error: null,
      economics: null,
      scenario: 'fixture-scenario',
      coding_agent: 'fixture-agent',
      started_at: '2026-09-14T00:00:00.000Z',
      finished_at: '2026-09-14T00:00:00.000Z',
      credential: 'fixture',
      os: 'linux',
    })}\n`,
  );
  writeFileSync(
    join(runPath, 'coding-agent-workdir', 'review.txt'),
    'Known defect identified\n',
  );

  const recipesRoot = join(cfg.config.evals.path, 'recipes');
  mkdirSync(recipesRoot, { recursive: true });
  const rubricPath = join(recipesRoot, 'rubric.md');
  writeFileSync(
    rubricPath,
    [
      '---',
      'id: worker-rubric',
      'title: Worker fixture',
      'status: ready',
      'tags: fixture',
      '---',
      '',
      'Inspect the retained output.',
      '',
      '## Acceptance Criteria',
      '- The output is inspected',
      '',
    ].join('\n'),
  );
  const checkerPath = join(recipesRoot, 'check-worker');
  writeFileSync(checkerPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(checkerPath, 0o700);
  const recipePath = join(recipesRoot, 'worker.yaml');
  const recipeBytes = [
    'schema_version: 1',
    'name: worker',
    'rubric: ./rubric.md',
    'checks:',
    '  - id: check-worker',
    '    checker: ./check-worker',
    '    criteria: [criterion-001]',
    '    timeout_seconds: 1',
    '',
  ].join('\n');
  writeFileSync(recipePath, recipeBytes);
  const request: ApplianceGradeRequest = {
    run_paths: [runPath],
    recipe_path: recipePath,
    recipe_sha256: createHash('sha256').update(recipeBytes).digest('hex'),
    evals_sha: 'b'.repeat(40),
    gauntlet_sha: 'c'.repeat(40),
    grades_root: join(cfg.config.root, 'grades'),
    scope: {
      schemaVersion: 1,
      kind: 'grading',
      agent: null,
      oauth: null,
      checks: [
        {
          check_id: 'check-worker',
          credential: null,
          api_key_env: null,
          api: null,
          model: null,
          endpoint: null,
        },
      ],
    },
  };
  const job = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  const containerId = 'a'.repeat(64);
  let inputRoot = '';
  let evidenceRoot = '';
  let outputRoot = '';
  let cleanupSawLifecycleLock = false;
  let cleanupSawAllLifecycleLocks = false;
  let failCleanup = false;
  let failReconciliationValidation = false;
  let execCount = 0;
  const calls: { command: string; args: readonly string[] }[] = [];
  const runner: CommandRunner = {
    run(
      command: string,
      args: readonly string[],
      _options?: CommandOptions,
    ): CommandResult {
      calls.push({ command, args });
      const git = fixtureGitResult(workerCfg, command, args);
      if (git !== null) return git;
      if (command === 'git' || command === 'bun') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (command === 'docker' && args[0] === 'exec' && args[1] === '--help') {
        return { status: 0, stdout: '--env-file list\n', stderr: '' };
      }
      if (
        command === 'docker' &&
        args[0] === 'container' &&
        args[1] === 'inspect'
      ) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              Id: failReconciliationValidation ? 'b'.repeat(64) : args[2],
              Image: 'sha256:image',
              Mounts: [
                {
                  Type: 'bind',
                  Source: inputRoot,
                  Destination: '/run/quorum/grading-input',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: outputRoot,
                  Destination: '/run/quorum/grading-output',
                  RW: true,
                },
                {
                  Type: 'bind',
                  Source: cfg.config.evals.path,
                  Destination: '/workspace/evals',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: cfg.config.superpowers.path,
                  Destination: '/workspace/superpowers',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: cfg.config.container.results_root,
                  Destination: '/workspace/evals/results',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: evidenceRoot,
                  Destination: '/run/quorum/grading-evidence',
                  RW: false,
                },
              ],
            },
          ]),
          stderr: '',
        };
      }
      if (command.endsWith('scripts/evals-container')) {
        if (args.at(-1) === 'build')
          return { status: 0, stdout: '', stderr: '' };
        if (args.at(-1) === 'status')
          return {
            status: 0,
            stdout: 'quorum-appliance: missing\n',
            stderr: '',
          };
        if (args.at(-1) === 'up') {
          inputRoot = args[args.indexOf('--grading-input') + 1] ?? '';
          outputRoot = args[args.indexOf('--grading-output') + 1] ?? '';
          evidenceRoot = args[args.indexOf('--grading-evidence') + 1] ?? '';
          return { status: 0, stdout: `${containerId}\n`, stderr: '' };
        }
        if (args.includes('exec')) {
          const quorum = args.indexOf('quorum');
          const containerSource = args[quorum + 2] ?? '';
          const source = containerSource;
          const gradeId = `worker-grade-${execCount++}`;
          const gradeDir = join(outputRoot, gradeId);
          mkdirSync(gradeDir, { recursive: true });
          const criterion = {
            criterion_id: 'criterion-001',
            verdict: 'pass' as const,
            observation: 'inspected',
            basis: 'fixture',
            limitations: '',
            evidence: [
              {
                kind: 'input' as const,
                path: 'coding-agent-workdir/review.txt',
              },
            ],
          };
          const frozenRequest = {
            schema_version: 1,
            status: 'frozen' as const,
            grade_id: gradeId,
            source_path: source,
            implementations: [
              {
                check_id: 'check-worker',
                kind: 'executable' as const,
                path: '/workspace/evals/recipes/check-worker',
                sha256: createHash('sha256')
                  .update(readFileSync(checkerPath))
                  .digest('hex'),
                source_revision: null,
                runtime_version: 'bun-container-fixture',
              },
            ],
          };
          const frozenRequestBody = `${JSON.stringify(frozenRequest)}\n`;
          const grade = GradeRecordSchema.parse({
            schema_version: 1,
            grade_id: gradeId,
            source: {
              key: source,
              path: source,
              run_id: basename(source),
              mode: 'legacy',
            },
            source_path: source,
            created_at: '2026-09-15T00:00:00.000Z',
            finished_at: '2026-09-15T00:00:01.000Z',
            status: 'completed',
            request_sha256: createHash('sha256')
              .update(frozenRequestBody)
              .digest('hex'),
            checks: [
              {
                check_id: 'check-worker',
                status: 'completed',
                result: {
                  schema_version: 1,
                  invocation_id: 'invocation-worker',
                  check_id: 'check-worker',
                  criteria: [criterion],
                },
                usage: { value: null, complete: true },
                accounting_source: 'none',
                artifacts: [],
                error: null,
                cleanup_complete: true,
              },
            ],
            criteria: [criterion],
            summary: 'pass',
            error: null,
          });
          writeFileSync(
            join(gradeDir, 'grade.json'),
            `${JSON.stringify(grade)}\n`,
          );
          writeFileSync(join(gradeDir, 'request.json'), frozenRequestBody);
          return { status: 0, stdout: '__QUORUM_GRADING_PID=23\n', stderr: '' };
        }
      }
      if (command === 'docker' && args[0] === 'rm' && args[1] === '-f') {
        cleanupSawLifecycleLock = existsSync(
          join(workerCfg.paths.locks, 'run.lock'),
        );
        cleanupSawAllLifecycleLocks =
          cleanupSawLifecycleLock &&
          existsSync(join(workerCfg.paths.locks, 'sync.lock')) &&
          existsSync(workerCfg.config.live_spend_lock ?? '');
        return failCleanup
          ? { status: 1, stdout: '', stderr: 'still running\n' }
          : { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  await runGradingJob(workerCfg, job.job_id, runner);
  const finished = readJob(workerCfg, job.job_id);
  const gradingExec = calls.find(
    ({ command, args }) =>
      command.endsWith('scripts/evals-container') && args.includes('exec'),
  );
  expect(gradingExec?.args.join(' ')).toContain('setsid --wait bash -lc');
  expect(finished.status).toBe('done');
  expect(finished.result.exit_code).toBe(0);
  expect(finished.artifacts.grade_dirs).toHaveLength(1);
  expect(finished.grading_dispatch?.container_run_paths).toHaveLength(1);
  expect(cleanupSawLifecycleLock).toBe(true);
  expect(cleanupSawAllLifecycleLocks).toBe(true);
  expect(
    readGradingCheckerFacts({
      root: finished.grading_request?.grades_root ?? '',
      gradeDirs: finished.artifacts.grade_dirs ?? [],
      recipe: {
        schema_version: 1,
        name: 'worker',
        rubric: './rubric.md',
        checks: [
          {
            id: 'check-worker',
            checker: './check-worker',
            criteria: ['criterion-001'],
            timeout_seconds: 1,
          },
        ],
      },
      evalsSha: request.evals_sha,
      gauntletSha: request.gauntlet_sha,
    }),
  ).toEqual([
    {
      check_id: 'check-worker',
      kind: 'executable',
      path: '/workspace/evals/recipes/check-worker',
      sha256: createHash('sha256')
        .update(readFileSync(checkerPath))
        .digest('hex'),
      source_revision: request.evals_sha,
      runtime_version: 'bun-container-fixture',
    },
  ]);
  expect(
    calls.some(({ args }) => args.includes('quorum') && args.includes('grade')),
  ).toBe(true);

  const rolledBack = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  failReconciliationValidation = true;
  const rollbackCallStart = calls.length;
  await expect(
    runGradingJob(workerCfg, rolledBack.job_id, runner),
  ).rejects.toThrow(/identified a different container/);
  const rollbackCalls = calls.slice(rollbackCallStart);
  expect(readJob(workerCfg, rolledBack.job_id).status).toBe('failed');
  expect(
    existsSync(
      join(workerCfg.config.root, 'grading-private', rolledBack.job_id),
    ),
  ).toBe(false);
  expect(existsSync(join(workerCfg.paths.locks, 'run.lock'))).toBe(false);
  expect(existsSync(join(workerCfg.paths.locks, 'sync.lock'))).toBe(false);
  expect(
    existsSync(
      join(workerCfg.config.live_spend_lock ?? '', '.quarantine.json'),
    ),
  ).toBe(false);
  expect(
    rollbackCalls.filter(
      ({ command, args }) =>
        command === 'docker' && args[0] === 'rm' && args[1] === '-f',
    ),
  ).toEqual([{ command: 'docker', args: ['rm', '-f', containerId] }]);

  const retry = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  const retryCallStart = calls.length;
  failCleanup = true;
  await expect(runGradingJob(workerCfg, retry.job_id, runner)).rejects.toThrow(
    /rollback of captured grading container|exact-ID settlement failed/,
  );
  const retryCalls = calls.slice(retryCallStart);
  const quarantined = readJob(workerCfg, retry.job_id);
  expect(quarantined.status).toBe('quarantined');
  expect(quarantined.container).toBeNull();
  expect(quarantined.grading_container_capture?.id).toBe(containerId);
  expect(quarantined.grading_container_capture?.name).toBe(
    workerCfg.config.container.name,
  );
  expect(quarantined.grading_container_capture?.rollback.status).toBe('failed');
  expect(quarantined.grading_container_capture?.settlement.status).toBe(
    'failed',
  );
  expect(
    existsSync(join(workerCfg.config.root, 'grading-private', retry.job_id)),
  ).toBe(true);
  expect(existsSync(join(workerCfg.paths.locks, 'run.lock'))).toBe(true);
  expect(existsSync(join(workerCfg.paths.locks, 'sync.lock'))).toBe(true);
  expect(
    existsSync(
      join(workerCfg.config.live_spend_lock ?? '', '.quarantine.json'),
    ),
  ).toBe(true);
  const removals = retryCalls.filter(
    ({ command, args }) =>
      command === 'docker' && args[0] === 'rm' && args[1] === '-f',
  );
  expect(removals).toHaveLength(2);
  expect(removals.every(({ args }) => args[2] === containerId)).toBe(true);
  expect(removals.some(({ args }) => args[2] === 'b'.repeat(64))).toBe(false);
  expect(
    retryCalls.some(
      ({ command, args }) =>
        command.endsWith('scripts/evals-container') && args.includes('exec'),
    ),
  ).toBe(false);

  const otherNamespace = loaded();
  const otherConfig: LoadedApplianceStateConfig = {
    ...otherNamespace,
    config: {
      ...otherNamespace.config,
      live_spend_lock: workerCfg.config.live_spend_lock,
    },
  };
  expect(() => acquireMutationLease(otherConfig)).toThrow(/quarantined/i);
});

test('grading provenance uses the observed Gauntlet launcher identity and revision', () => {
  const cfg = loaded();
  const gradesRoot = join(cfg.config.root, 'gauntlet-grades');
  const gradeDir = join(gradesRoot, 'gauntlet-grade');
  mkdirSync(gradeDir, { recursive: true });
  const source = '/run/quorum/grading-input/source-0/run-a';
  const launcher = join(cfg.config.root, 'bin/gauntlet-selected');
  mkdirSync(join(cfg.config.root, 'bin'), { recursive: true });
  writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(launcher, 0o700);
  const launcherSha = createHash('sha256')
    .update(readFileSync(launcher))
    .digest('hex');
  const frozenRequest = {
    schema_version: 1,
    status: 'frozen' as const,
    grade_id: 'gauntlet-grade',
    source_path: source,
    implementations: [
      {
        check_id: 'check-gauntlet',
        kind: 'gauntlet-assess' as const,
        path: launcher,
        sha256: launcherSha,
        source_revision: null,
        runtime_version: 'bun-container-fixture',
      },
    ],
  };
  const frozenRequestBody = `${JSON.stringify(frozenRequest)}\n`;
  const grade = GradeRecordSchema.parse({
    schema_version: 1,
    grade_id: 'gauntlet-grade',
    source: {
      key: source,
      path: source,
      run_id: 'run-a',
      mode: 'legacy',
    },
    source_path: source,
    created_at: '2026-09-15T00:00:00.000Z',
    finished_at: '2026-09-15T00:00:01.000Z',
    status: 'completed',
    request_sha256: createHash('sha256')
      .update(frozenRequestBody)
      .digest('hex'),
    checks: [],
    criteria: [],
    summary: 'indeterminate',
    error: null,
  });
  writeFileSync(join(gradeDir, 'grade.json'), `${JSON.stringify(grade)}\n`);
  writeFileSync(join(gradeDir, 'request.json'), frozenRequestBody);
  const recipe: Recipe = {
    schema_version: 1,
    name: 'gauntlet',
    rubric: 'retained',
    checks: [
      {
        id: 'check-gauntlet',
        checker: 'gauntlet-assess',
        criteria: ['criterion-a'],
        timeout_seconds: 1,
      },
    ],
  };

  expect(
    readGradingCheckerFacts({
      root: gradesRoot,
      gradeDirs: [gradeDir],
      recipe,
      evalsSha: 'b'.repeat(40),
      gauntletSha: 'c'.repeat(40),
    }),
  ).toEqual([
    {
      check_id: 'check-gauntlet',
      kind: 'gauntlet-assess',
      path: launcher,
      sha256: launcherSha,
      source_revision: 'c'.repeat(40),
      runtime_version: 'bun-container-fixture',
    },
  ]);
  writeFileSync(join(gradeDir, 'request.json'), `${frozenRequestBody}tampered`);
  expect(() =>
    readGradingCheckerFacts({
      root: gradesRoot,
      gradeDirs: [gradeDir],
      recipe,
      evalsSha: 'b'.repeat(40),
      gauntletSha: 'c'.repeat(40),
    }),
  ).toThrow('grade request digest');
});

test('runGradingJob publishes an explicit refusal and skips Docker when every source cannot be prepared', async () => {
  const cfg = loaded();
  const workerCfg: LoadedApplianceStateConfig = {
    ...cfg,
    config: {
      ...cfg.config,
      live_spend_lock: join(cfg.config.root, 'live-spend.lock.d'),
    },
  };
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  const calls: { command: string; args: readonly string[] }[] = [];
  await runGradingJob(workerCfg, job.job_id, preflightRunner(workerCfg, calls));

  const finished = readJob(workerCfg, job.job_id);
  expect(finished.status).toBe('done');
  expect(finished.result.exit_code).toBe(2);
  expect(finished.container).toBeNull();
  expect(finished.grading_dispatch?.requested_run_paths).toEqual(
    request.run_paths,
  );
  expect(finished.grading_dispatch?.container_run_paths).toEqual([]);
  expect(finished.grading_dispatch?.refused_run_paths).toEqual(
    request.run_paths,
  );
  expect(finished.artifacts.grade_dirs).toHaveLength(1);
  const grade = JSON.parse(
    readFileSync(
      join(finished.artifacts.grade_dirs?.[0] ?? '', 'grade.json'),
      'utf8',
    ),
  ) as { status: string; source_path: string; error: string | null };
  expect(grade.status).toBe('refused');
  expect(grade.source_path).toBe(request.run_paths[0] ?? '');
  expect(grade.error).toContain('verdict.json');
  expect(calls.some(({ command }) => command === 'docker')).toBe(false);
});

test('runGradingJob rejects a changed pinned recipe before source staging or container launch', async () => {
  const cfg = loaded();
  const workerCfg: LoadedApplianceStateConfig = {
    ...cfg,
    config: {
      ...cfg.config,
      live_spend_lock: join(cfg.config.root, 'live-spend.lock.d'),
    },
  };
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  writeFileSync(request.recipe_path, 'schema_version: 1\nname: changed\n');
  const calls: { command: string; args: readonly string[] }[] = [];

  await expect(
    runGradingJob(workerCfg, job.job_id, preflightRunner(workerCfg, calls)),
  ).rejects.toThrow('grading recipe digest does not match the frozen request');

  const failed = readJob(workerCfg, job.job_id);
  expect(failed.status).toBe('failed');
  expect(failed.result.exit_code).toBe(1);
  expect(failed.container).toBeNull();
  expect(calls.some(({ command }) => command === 'docker')).toBe(false);
});

test('runGradingJob rechecks the pinned checker identity before dispatch', async () => {
  const cfg = loaded();
  const workerCfg: LoadedApplianceStateConfig = {
    ...cfg,
    config: {
      ...cfg.config,
      live_spend_lock: join(cfg.config.root, 'live-spend.lock.d'),
    },
  };
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  writeFileSync(
    join(workerCfg.config.evals.path, 'recipes/check-a'),
    '#!/bin/sh\nexit 1\n',
    {
      mode: 0o700,
    },
  );
  const calls: { command: string; args: readonly string[] }[] = [];
  const base = preflightRunner(workerCfg, calls);
  const runner: CommandRunner = {
    run(command, args, options) {
      if (command === 'git' && args.includes('--ignored=matching')) {
        return { status: 0, stdout: ' M recipes/check-a\n', stderr: '' };
      }
      return base.run(command, args, options);
    },
  };

  await expect(runGradingJob(workerCfg, job.job_id, runner)).rejects.toThrow(
    'modified, untracked, or ignored',
  );
  expect(readJob(workerCfg, job.job_id).container).toBeNull();
  expect(calls.some(({ command }) => command === 'docker')).toBe(false);
});

test('appliance grade propagates a completed grading result code while preserving the job payload', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const outputs: string[] = [];
  const exits: number[] = [];
  const pinRunner = preflightRunner(cfg);
  const program = createApplianceProgram({
    loadConfig: () => cfg,
    commandRunner: pinRunner,
    stdout: (text) => outputs.push(text),
    stderr: () => {},
    setExitCode: (code) => exits.push(code),
    actions: {
      grade: async (args, received) => {
        expect(args.runPaths).toEqual([request.run_paths[0] ?? '']);
        expect(received).toEqual(request);
        return {
          kind: 'grade',
          status: 'done',
          result: { exit_code: 2, summary: 'one source refused' },
          job_id: 'job-grade-result',
        };
      },
    },
  });

  await program.parseAsync([
    'node',
    'evals-appliance',
    'grade',
    request.run_paths[0] ?? '',
    '--grader',
    request.recipe_path,
    '--json',
  ]);

  expect(exits).toEqual([2]);
  expect(JSON.parse(outputs.join(''))).toMatchObject({
    ok: false,
    kind: 'grade',
    result: { exit_code: 2 },
  });
});

test('grade cancellation targets the captured container id and keeps the terminal grade readable without bundle material', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(cfg),
  });
  const gradesRoot = join(cfg.config.root, 'grades');
  const gradeDir = join(gradesRoot, 'cancelled-grade');
  mkdirSync(gradeDir, { recursive: true });
  writeFileSync(
    join(gradeDir, 'grade.json'),
    `${JSON.stringify({
      schema_version: 1,
      grade_id: 'cancelled-grade',
      source: {
        key: '/run/quorum/grading-input/source-0/run-a',
        path: '/run/quorum/grading-input/source-0/run-a',
        run_id: 'run-a',
        mode: 'legacy',
      },
      source_path: '/run/quorum/grading-input/source-0/run-a',
      created_at: '2026-09-15T00:00:00.000Z',
      finished_at: '2026-09-15T00:00:01.000Z',
      status: 'cancelled',
      request_sha256: 'e'.repeat(64),
      checks: [],
      criteria: [],
      summary: 'indeterminate',
      error: 'cancelled by operator',
    })}\n`,
  );
  const mounts = {
    inputHostRoot: join(cfg.config.root, 'private-input'),
    inputContainerRoot: '/run/quorum/grading-input',
    gradesHostRoot: gradesRoot,
    gradesContainerRoot: '/run/quorum/grading-output',
  } as const;
  const evidenceMount = {
    evidenceHostRoot: join(cfg.config.root, 'private-evidence'),
    evidenceContainerRoot: '/run/quorum/grading-evidence',
  } as const;
  const capturedId = 'f'.repeat(64);
  updateJobForCancellation(cfg, job.job_id, {
    gradeDir,
    mounts,
    evidenceMount,
    capturedId,
  });
  const calls: { command: string; args: readonly string[] }[] = [];
  const runner: CommandRunner = {
    run(command: string, args: readonly string[]): CommandResult {
      calls.push({ command, args });
      if (command === 'docker' && args[0] === 'container') {
        return {
          status: 0,
          stdout: JSON.stringify([{ Id: capturedId }]),
          stderr: '',
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };

  const cancelled = await cancelJob(cfg, job.job_id, runner, {
    graceMs: 0,
    pollIntervalMs: 1,
  });
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.result.exit_code).toBe(130);
  expect(calls).toContainEqual({
    command: 'docker',
    args: ['exec', capturedId, 'bash', '-c', 'kill -INT -- -456'],
  });
  expect(statusPayload(cfg, job.job_id).status).toBe('cancelled');
  expect(showPayload(cfg, job.job_id, true)).toMatchObject({
    kind: 'grade',
    grades: [{ status: 'cancelled' }],
  });
});

test('runGradingJob retains a mixed refusal and valid grade with distinct checker credentials', async () => {
  const cfg = loaded();
  const workerCfg: LoadedApplianceStateConfig = {
    ...cfg,
    config: {
      ...cfg.config,
      live_spend_lock: join(cfg.config.root, 'live-spend.lock.d'),
    },
  };
  writeFileSync(workerCfg.configPath, `${JSON.stringify(workerCfg.config)}\n`);
  const resultsRoot = cfg.config.container.results_root;
  const refusedPath = join(resultsRoot, 'run-refused');
  const validPath = join(resultsRoot, 'run-valid');
  mkdirSync(refusedPath, { recursive: true });
  mkdirSync(join(validPath, 'coding-agent-workdir'), { recursive: true });
  writeFileSync(
    join(validPath, 'verdict.json'),
    `${JSON.stringify({
      schema: 1,
      final: 'pass',
      final_reason: 'fixture terminal run',
      gauntlet: null,
      checks: [],
      error: null,
      economics: null,
      scenario: 'fixture-scenario',
      coding_agent: 'fixture-agent',
      started_at: '2026-09-14T00:00:00.000Z',
      finished_at: '2026-09-14T00:00:00.000Z',
      credential: 'fixture',
      os: 'linux',
    })}\n`,
  );
  writeFileSync(
    join(validPath, 'coding-agent-workdir', 'review.txt'),
    'Known defect identified\n',
  );

  const recipesRoot = join(cfg.config.evals.path, 'recipes');
  mkdirSync(recipesRoot, { recursive: true });
  const rubricPath = join(recipesRoot, 'mixed-rubric.md');
  writeFileSync(
    rubricPath,
    [
      '---',
      'id: mixed-rubric',
      'title: Mixed worker fixture',
      'status: ready',
      'tags: fixture',
      '---',
      '',
      'Inspect the retained output.',
      '',
      '## Acceptance Criteria',
      '- The first checker runs',
      '- The second checker runs',
      '',
    ].join('\n'),
  );
  const checkerOne = join(recipesRoot, 'check-one');
  const checkerTwo = join(recipesRoot, 'check-two');
  for (const checker of [checkerOne, checkerTwo]) {
    writeFileSync(checker, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    chmodSync(checker, 0o700);
  }
  const recipePath = join(recipesRoot, 'mixed.yaml');
  const recipeBytes = [
    'schema_version: 1',
    'name: mixed',
    'rubric: ./mixed-rubric.md',
    'checks:',
    '  - id: check-one',
    '    checker: ./check-one',
    '    criteria: [criterion-001]',
    '    timeout_seconds: 1',
    '    credential: first',
    '  - id: check-two',
    '    checker: ./check-two',
    '    criteria: [criterion-002]',
    '    timeout_seconds: 1',
    '    credential: second',
    '',
  ].join('\n');
  writeFileSync(recipePath, recipeBytes, { mode: 0o600 });

  const bundleRoot = workerCfg.config.credential_bundle.path;
  mkdirSync(bundleRoot, { recursive: true });
  writeFileSync(
    join(bundleRoot, 'metadata.json'),
    `${JSON.stringify({
      bundle_id: 'bundle-mixed',
      rotated_at: '2026-09-15T00:00:00.000Z',
      providers: ['fixture'],
    })}\n`,
  );
  writeFileSync(
    join(bundleRoot, 'credentials.env'),
    "FIRST_KEY='first-secret'\nSECOND_KEY='second-secret'\n",
    { mode: 0o600 },
  );

  const request: ApplianceGradeRequest = {
    run_paths: [refusedPath, validPath],
    recipe_path: recipePath,
    recipe_sha256: createHash('sha256').update(recipeBytes).digest('hex'),
    evals_sha: 'b'.repeat(40),
    gauntlet_sha: 'c'.repeat(40),
    grades_root: join(cfg.config.root, 'grades'),
    scope: {
      schemaVersion: 1,
      kind: 'grading',
      agent: null,
      oauth: null,
      checks: [
        {
          check_id: 'check-one',
          credential: 'first',
          api_key_env: 'FIRST_KEY',
          api: 'openai-chat',
          model: 'fixture-first',
          endpoint: null,
        },
        {
          check_id: 'check-two',
          credential: 'second',
          api_key_env: 'SECOND_KEY',
          api: 'openai-chat',
          model: 'fixture-second',
          endpoint: null,
        },
      ],
    },
  };
  const job = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });

  const scriptsRoot = join(cfg.config.evals.path, 'scripts');
  mkdirSync(scriptsRoot, { recursive: true });
  const wrapperPath = join(scriptsRoot, 'evals-container');
  writeFileSync(wrapperPath, '#!/bin/sh\n', { mode: 0o700 });
  chmodSync(wrapperPath, 0o700);
  const containerId = 'a'.repeat(64);
  let inputRoot = '';
  let evidenceRoot = '';
  let outputRoot = '';
  let credentialsRoot = '';
  let execCount = 0;
  let failInnerGrade = false;
  let refuseInnerGrade = false;
  const stagedCredentials: Record<string, string> = {};
  const calls: { command: string; args: readonly string[] }[] = [];
  const baseRunner = preflightRunner(workerCfg, calls);
  const runner: CommandRunner = {
    run(
      command: string,
      args: readonly string[],
      _options?: CommandOptions,
    ): CommandResult {
      calls.push({ command, args });
      if (command === 'git' || command === 'bun') {
        return baseRunner.run(command, args);
      }
      if (command === 'docker' && args[0] === 'exec' && args[1] === '--help') {
        return { status: 0, stdout: '--env-file list\n', stderr: '' };
      }
      if (
        command === 'docker' &&
        args[0] === 'container' &&
        args[1] === 'inspect'
      ) {
        const credentialMount =
          credentialsRoot === ''
            ? []
            : [
                {
                  Type: 'bind',
                  Source: credentialsRoot,
                  Destination: '/run/quorum/grading-credentials',
                  RW: false,
                },
              ];
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              Id: args[2],
              Image: 'sha256:image',
              Mounts: [
                {
                  Type: 'bind',
                  Source: inputRoot,
                  Destination: '/run/quorum/grading-input',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: outputRoot,
                  Destination: '/run/quorum/grading-output',
                  RW: true,
                },
                {
                  Type: 'bind',
                  Source: cfg.config.evals.path,
                  Destination: '/workspace/evals',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: cfg.config.superpowers.path,
                  Destination: '/workspace/superpowers',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: cfg.config.container.results_root,
                  Destination: '/workspace/evals/results',
                  RW: false,
                },
                {
                  Type: 'bind',
                  Source: evidenceRoot,
                  Destination: '/run/quorum/grading-evidence',
                  RW: false,
                },
                ...credentialMount,
              ],
            },
          ]),
          stderr: '',
        };
      }
      if (command.endsWith('scripts/evals-container')) {
        if (args.at(-1) === 'build')
          return { status: 0, stdout: '', stderr: '' };
        if (args.at(-1) === 'status')
          return {
            status: 0,
            stdout: 'quorum-appliance: missing\n',
            stderr: '',
          };
        if (args.at(-1) === 'up') {
          inputRoot = args[args.indexOf('--grading-input') + 1] ?? '';
          outputRoot = args[args.indexOf('--grading-output') + 1] ?? '';
          evidenceRoot = args[args.indexOf('--grading-evidence') + 1] ?? '';
          credentialsRoot =
            args[args.indexOf('--grading-credentials') + 1] ?? '';
          expect(credentialsRoot).not.toBe('');
          for (const checkId of ['check-one', 'check-two']) {
            const path = join(credentialsRoot, `${checkId}.json`);
            expect(existsSync(path)).toBe(true);
            stagedCredentials[checkId] = (
              JSON.parse(readFileSync(path, 'utf8')) as {
                QUORUM_CHECK_API_KEY: string;
              }
            ).QUORUM_CHECK_API_KEY;
          }
          return { status: 0, stdout: `${containerId}\n`, stderr: '' };
        }
        if (args.includes('exec')) {
          if (failInnerGrade) {
            return {
              status: 1,
              stdout: '',
              stderr: 'inner quorum grade failed before publication\n',
            };
          }
          const quorum = args.indexOf('quorum');
          const containerSource = args[quorum + 2] ?? '';
          const source = containerSource;
          const gradeId = `mixed-grade-${execCount++}`;
          const gradeDir = join(outputRoot, gradeId);
          mkdirSync(gradeDir, { recursive: true });
          if (refuseInnerGrade) {
            const grade = GradeRecordSchema.parse(
              refusedGrade(gradeId, source),
            );
            writeFileSync(
              join(gradeDir, 'grade.json'),
              `${JSON.stringify(grade)}\n`,
            );
            return {
              status: 0,
              stdout: '__QUORUM_GRADING_PID=23\n',
              stderr: '',
            };
          }
          const criteria = [
            {
              criterion_id: 'criterion-001',
              verdict: 'pass' as const,
              observation: 'first checker ran',
              basis: 'fixture',
              limitations: '',
              evidence: [{ kind: 'input' as const, path: 'output/review.txt' }],
            },
            {
              criterion_id: 'criterion-002',
              verdict: 'pass' as const,
              observation: 'second checker ran',
              basis: 'fixture',
              limitations: '',
              evidence: [{ kind: 'input' as const, path: 'output/review.txt' }],
            },
          ];
          const frozenRequest = {
            schema_version: 1,
            status: 'frozen' as const,
            grade_id: gradeId,
            source_path: source,
            implementations: [
              {
                check_id: 'check-one',
                kind: 'executable' as const,
                path: '/workspace/evals/recipes/check-one',
                sha256: createHash('sha256')
                  .update(readFileSync(checkerOne))
                  .digest('hex'),
                source_revision: null,
                runtime_version: 'bun-container-fixture',
              },
              {
                check_id: 'check-two',
                kind: 'executable' as const,
                path: '/workspace/evals/recipes/check-two',
                sha256: createHash('sha256')
                  .update(readFileSync(checkerTwo))
                  .digest('hex'),
                source_revision: null,
                runtime_version: 'bun-container-fixture',
              },
            ],
          };
          const frozenRequestBody = `${JSON.stringify(frozenRequest)}\n`;
          const grade = GradeRecordSchema.parse({
            schema_version: 1,
            grade_id: gradeId,
            source: {
              key: source,
              path: source,
              run_id: basename(source),
              mode: 'legacy',
            },
            source_path: source,
            created_at: '2026-09-15T00:00:00.000Z',
            finished_at: '2026-09-15T00:00:01.000Z',
            status: 'completed',
            request_sha256: createHash('sha256')
              .update(frozenRequestBody)
              .digest('hex'),
            checks: ['check-one', 'check-two'].map((checkId, index) => ({
              check_id: checkId,
              status: 'completed',
              result: {
                schema_version: 1,
                invocation_id: `invocation-${checkId}`,
                check_id: checkId,
                criteria: [criteria[index]],
              },
              usage: { value: null, complete: true },
              accounting_source: 'none',
              artifacts: [],
              error: null,
              cleanup_complete: true,
            })),
            criteria,
            summary: 'pass',
            error: null,
          });
          writeFileSync(
            join(gradeDir, 'grade.json'),
            `${JSON.stringify(grade)}\n`,
          );
          writeFileSync(join(gradeDir, 'request.json'), frozenRequestBody);
          return { status: 0, stdout: '__QUORUM_GRADING_PID=23\n', stderr: '' };
        }
      }
      if (command === 'docker' && args[0] === 'rm' && args[1] === '-f') {
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };

  await runGradingJob(workerCfg, job.job_id, runner);
  const finished = readJob(workerCfg, job.job_id);
  expect(finished.status).toBe('done');
  expect(finished.result.exit_code).toBe(2);
  expect(finished.grading_dispatch?.requested_run_paths).toEqual(
    request.run_paths,
  );
  expect(finished.grading_dispatch?.container_run_paths).toHaveLength(1);
  expect(finished.grading_dispatch?.refused_run_paths).toEqual([refusedPath]);
  expect(finished.artifacts.grade_dirs).toHaveLength(2);
  const grades = (finished.artifacts.grade_dirs ?? []).map((directory) =>
    GradeRecordSchema.parse(
      JSON.parse(readFileSync(join(directory, 'grade.json'), 'utf8')),
    ),
  );
  expect(grades.map((grade) => grade.status)).toEqual(['refused', 'completed']);
  expect(grades.find((grade) => grade.status === 'completed')?.summary).toBe(
    'pass',
  );
  expect(stagedCredentials).toEqual({
    'check-one': 'first-secret',
    'check-two': 'second-secret',
  });
  expect(
    calls.some(
      ({ command, args }) =>
        command.endsWith('scripts/evals-container') && args.includes('grade'),
    ),
  ).toBe(true);

  const failedLaunch = await submitGradingJob({
    loaded: workerCfg,
    request,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  failInnerGrade = true;
  await runGradingJob(workerCfg, failedLaunch.job_id, runner);
  const failed = readJob(workerCfg, failedLaunch.job_id);
  expect(failed.status).toBe('failed');
  expect(failed.result.exit_code).toBe(1);
  expect(failed.grading_dispatch?.refused_run_paths).toEqual([refusedPath]);
  expect(failed.grading_dispatch?.container_run_paths).toHaveLength(1);
  expect(failed.artifacts.grade_dirs).toHaveLength(1);
  expect(failed.container).toMatchObject({ id: containerId });

  const allContainerRequest: ApplianceGradeRequest = {
    ...request,
    run_paths: [validPath],
  };
  const allRefused = await submitGradingJob({
    loaded: workerCfg,
    request: allContainerRequest,
    requester: { agent: null },
    runner: preflightRunner(workerCfg),
  });
  failInnerGrade = false;
  refuseInnerGrade = true;
  await runGradingJob(workerCfg, allRefused.job_id, runner);
  const allRefusedFinished = readJob(workerCfg, allRefused.job_id);
  expect(allRefusedFinished.status).toBe('done');
  expect(allRefusedFinished.result.exit_code).toBe(2);
  expect(allRefusedFinished.grading_dispatch?.refused_run_paths).toEqual([]);
  expect(allRefusedFinished.grading_dispatch?.container_run_paths).toHaveLength(
    1,
  );
  const [allRefusedGradeDir] = allRefusedFinished.artifacts.grade_dirs ?? [];
  if (allRefusedGradeDir === undefined) {
    throw new Error('all-container refusal did not publish a grade directory');
  }
  expect(
    GradeRecordSchema.parse(
      JSON.parse(readFileSync(join(allRefusedGradeDir, 'grade.json'), 'utf8')),
    ).status,
  ).toBe('refused');
  expect(statusPayload(workerCfg, allRefused.job_id)).toMatchObject({
    status: 'done',
    summary: { refused: 1 },
  });
  expect(showPayload(workerCfg, allRefused.job_id, true)).toMatchObject({
    status: 'done',
    grades: [{ status: 'refused' }],
  });
});

function updateJobForCancellation(
  cfg: LoadedApplianceStateConfig,
  jobId: string,
  args: {
    readonly gradeDir: string;
    readonly mounts: {
      readonly inputHostRoot: string;
      readonly inputContainerRoot: string;
      readonly gradesHostRoot: string;
      readonly gradesContainerRoot: string;
    };
    readonly evidenceMount: {
      readonly evidenceHostRoot: string;
      readonly evidenceContainerRoot: string;
    };
    readonly capturedId: string;
  },
): void {
  updateJob(cfg, jobId, (current) => ({
    ...current,
    status: 'running',
    container: {
      name: cfg.config.container.name,
      id: args.capturedId,
      image_id: 'sha256:image',
      mount_signature: '1'.repeat(64),
      grading_mounts: args.mounts,
      grading_evidence_mount: args.evidenceMount,
    },
    process: {
      host_pid: process.pid,
      host_pgid: process.pid,
      container_pid: 456,
      container_pgid: 456,
    },
    artifacts: {
      ...current.artifacts,
      grade_dirs: [args.gradeDir],
    },
    grading_dispatch: {
      requested_run_paths: current.grading_request?.run_paths ?? [],
      container_run_paths: ['/run/quorum/grading-input/source-0/run-a'],
      refused_run_paths: [],
      grade_dirs: [args.gradeDir],
    },
  }));
}
