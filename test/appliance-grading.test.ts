import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
import { runGradingJob, submitGradingJob } from '../src/appliance/grading.ts';
import { createJob, readJob, updateJob } from '../src/appliance/jobs.ts';
import { cancelJob } from '../src/appliance/process.ts';
import { showPayload, statusPayload } from '../src/appliance/summary.ts';
import type { LoadedApplianceStateConfig } from '../src/appliance/types.ts';
import { GradeRecordSchema } from '../src/contracts/grading.ts';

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
      if (command === 'git' && args.includes('rev-parse')) {
        const repo = args[1] ?? '';
        const fill =
          repo === cfg.config.evals.path
            ? 'b'
            : repo === cfg.config.gauntlet.path
              ? 'c'
              : 'd';
        return { status: 0, stdout: `${fill.repeat(40)}\n`, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

test('submitGradingJob writes an immutable grade job request before launch', async () => {
  const cfg = loaded();
  const request = requestFor(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null, thread: 'thread-a', task: 'task-a' },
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
  });
  const containerId = 'a'.repeat(64);
  let inputRoot = '';
  let evidenceRoot = '';
  let outputRoot = '';
  const calls: { command: string; args: readonly string[] }[] = [];
  const runner: CommandRunner = {
    run(
      command: string,
      args: readonly string[],
      _options?: CommandOptions,
    ): CommandResult {
      calls.push({ command, args });
      if (command === 'git' && args.includes('rev-parse')) {
        const repo = args[1] ?? '';
        return {
          status: 0,
          stdout: `${repo.endsWith('/evals') ? 'b' : repo.endsWith('/gauntlet') ? 'c' : 'd'.repeat(40)}${repo.endsWith('/evals') || repo.endsWith('/gauntlet') ? ''.padEnd(39, repo.endsWith('/evals') ? 'b' : 'c') : ''}\n`,
          stderr: '',
        };
      }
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
          const source = join(
            inputRoot,
            ...containerSource
              .replace('/run/quorum/grading-input/', '')
              .split('/'),
          );
          const gradeId = 'worker-grade';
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
            request_sha256: 'e'.repeat(64),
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
          return { status: 0, stdout: '__QUORUM_GRADING_PID=23\n', stderr: '' };
        }
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  await runGradingJob(workerCfg, job.job_id, runner);
  const finished = readJob(workerCfg, job.job_id);
  expect(finished.status).toBe('done');
  expect(finished.result.exit_code).toBe(0);
  expect(finished.artifacts.grade_dirs).toHaveLength(1);
  expect(finished.grading_dispatch?.container_run_paths).toHaveLength(1);
  expect(
    calls.some(({ args }) => args.includes('quorum') && args.includes('grade')),
  ).toBe(true);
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
        key: request.run_paths[0],
        path: request.run_paths[0],
        run_id: 'run-a',
        mode: 'legacy',
      },
      source_path: request.run_paths[0],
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
          const quorum = args.indexOf('quorum');
          const containerSource = args[quorum + 2] ?? '';
          const relativeSource = containerSource
            .replace('/run/quorum/grading-input/', '')
            .split('/');
          const source = join(inputRoot, ...relativeSource);
          const gradeId = `mixed-grade-${execCount++}`;
          const gradeDir = join(outputRoot, gradeId);
          mkdirSync(gradeDir, { recursive: true });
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
            request_sha256: 'e'.repeat(64),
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
      container_run_paths: [],
      refused_run_paths: [],
      grade_dirs: [args.gradeDir],
    },
  }));
}
