import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CommandResult,
  CommandRunner,
} from '../src/agents/command-runner.ts';
import {
  createApplianceActions,
  createApplianceProgram,
} from '../src/appliance/cli.ts';
import { gradingUpContainerArgs } from '../src/appliance/container.ts';
import { submitGradingJob } from '../src/appliance/grading.ts';
import { stageGradingCredentials } from '../src/appliance/grading-credentials.ts';
import { inspectGradingCoverage } from '../src/appliance/grading-results.ts';
import { updateJob } from '../src/appliance/jobs.ts';
import { cancelJob } from '../src/appliance/process.ts';
import {
  costsPayload,
  showPayload,
  statusPayload,
} from '../src/appliance/summary.ts';
import type {
  ApplianceGradeRequest,
  GradingCredentialScope,
  LoadedApplianceConfig,
  LoadedApplianceStateConfig,
} from '../src/appliance/types.ts';
import { deleteProcessEnv, envSnapshot, setProcessEnv } from '../src/env.ts';
import { assertInventory, inventoryFiles } from '../src/grading/files.ts';
import { gradeRetainedRuns } from '../src/grading/service.ts';
import { createGradingFixture } from './grading-fixture.ts';

function applianceState(root: string): LoadedApplianceStateConfig {
  for (const path of [
    'state/jobs',
    'state/locks',
    'state/provenance',
    'evals/results',
    'evals/recipes',
    'superpowers',
    'gauntlet',
  ])
    mkdirSync(join(root, path), { recursive: true });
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
      grading_root: join(root, 'grades'),
    },
    paths: {
      jobs: join(root, 'state/jobs'),
      locks: join(root, 'state/locks'),
      provenance: join(root, 'state/provenance'),
    },
  };
}

const simpleScope = (checkId: string): GradingCredentialScope => ({
  schemaVersion: 1,
  kind: 'grading',
  agent: null,
  oauth: null,
  checks: [
    {
      check_id: checkId,
      credential: null,
      api_key_env: null,
      api: null,
      model: null,
      endpoint: null,
    },
  ],
});

function fixtureRunner(cfg: LoadedApplianceStateConfig): CommandRunner {
  return {
    run(command: string, args: readonly string[]): CommandResult {
      if (command !== 'git') return { status: 0, stdout: '', stderr: '' };
      if (args.includes('cat-file'))
        return { status: 0, stdout: 'blob\n', stderr: '' };
      if (args.includes('rev-parse')) {
        const selector = args.at(-1) ?? '';
        const separator = selector.indexOf(':');
        if (separator >= 0) {
          const relativePath = selector.slice(separator + 1);
          const bytes = readFileSync(join(cfg.config.evals.path, relativePath));
          const blobSha = createHash('sha1')
            .update(`blob ${bytes.byteLength}\0`)
            .update(bytes)
            .digest('hex');
          return { status: 0, stdout: `${blobSha}\n`, stderr: '' };
        }
        return { status: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
}

function applianceRequest(
  cfg: LoadedApplianceStateConfig,
): ApplianceGradeRequest {
  const runPath = join(cfg.config.container.results_root, 'retained-run');
  const recipePath = join(cfg.config.evals.path, 'recipes', 'retained.yaml');
  const checkerPath = join(cfg.config.evals.path, 'recipes', 'check-a');
  mkdirSync(runPath, { recursive: true });
  const recipeBytes = [
    'schema_version: 1',
    'name: retained',
    'rubric: retained',
    'checks:',
    '  - id: check-a',
    '    checker: ./check-a',
    '    criteria: [criterion-a]',
    '    timeout_seconds: 1',
    '',
  ].join('\n');
  writeFileSync(recipePath, recipeBytes, { mode: 0o600 });
  writeFileSync(checkerPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(checkerPath, 0o700);
  return {
    run_paths: [runPath],
    recipe_path: recipePath,
    recipe_sha256: createHash('sha256').update(recipeBytes).digest('hex'),
    evals_sha: 'b'.repeat(40),
    gauntlet_sha: 'c'.repeat(40),
    grades_root: cfg.config.grading_root ?? join(cfg.config.root, 'grades'),
    scope: simpleScope('check-a'),
  };
}

function writeCredentialRubric(root: string): string {
  const path = join(root, 'credential-rubric.md');
  writeFileSync(
    path,
    [
      '---',
      'id: credential-isolation',
      'title: Credential isolation',
      'status: ready',
      'tags: fixture, credentials',
      '---',
      '',
      'Inspect each checker environment through the local loopback.',
      '',
      '## Acceptance Criteria',
      '- The deterministic checker receives no credential.',
      '- The first credentialed checker receives only its selected key.',
      '- The second credentialed checker receives only its selected key.',
      '',
    ].join('\n'),
  );
  return path;
}

function writeCredentialRecipe(
  root: string,
  checkerPath: string,
  rubricPath: string,
  endpoint: string,
): string {
  const path = join(root, 'credential-recipe.yaml');
  const recipe = [
    'schema_version: 1',
    'name: credential-isolation',
    `rubric: ${rubricPath}`,
    'checks:',
    '  - id: deterministic',
    `    checker: ${checkerPath}`,
    '    criteria: [criterion-001]',
    '    timeout_seconds: 30',
    '    config:',
    `      endpoint: ${endpoint}`,
    '  - id: judge-a',
    `    checker: ${checkerPath}`,
    '    criteria: [criterion-002]',
    '    timeout_seconds: 30',
    '    credential: judge_a',
    '    config:',
    `      endpoint: ${endpoint}`,
    '  - id: judge-b',
    `    checker: ${checkerPath}`,
    '    criteria: [criterion-003]',
    '    timeout_seconds: 30',
    '    credential: judge_b',
    '    config:',
    `      endpoint: ${endpoint}`,
    '',
  ].join('\n');
  writeFileSync(path, recipe, { mode: 0o600 });
  return path;
}

function writeCredentialChecker(path: string): void {
  writeFileSync(
    path,
    `#!/usr/bin/env bun
const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());
const selected = process.env.QUORUM_CHECK_API_KEY ?? null;
const snapshot = {
  pid: process.pid,
  check_id: input.check_id,
  selected,
  judge_a: process.env.JUDGE_A_KEY ?? null,
  judge_b: process.env.JUDGE_B_KEY ?? null,
  subject: process.env.SUBJECT_API_KEY ?? null,
  anthropic: process.env.ANTHROPIC_API_KEY ?? null,
};
await Bun.write('environment.json', JSON.stringify(snapshot) + '\\n');
if (selected !== null) {
  const response = await fetch(input.config.endpoint, {
    headers: {
      'x-check-id': input.check_id,
      authorization: 'Bearer ' + selected,
    },
  });
  if (!response.ok) process.exit(3);
}
const criteria = input.criteria.map((criterion) => ({
  criterion_id: criterion.criterion_id,
  verdict: 'pass',
  observation: 'The checker observed its projected environment.',
  basis: 'The checker completed a loopback request with the selected projection.',
  limitations: 'The loopback transport is a qualification fixture.',
  evidence: [{ kind: 'artifact', path: 'environment.json' }],
}));
process.stdout.write(JSON.stringify({
  schema_version: 1,
  invocation_id: input.invocation_id,
  check_id: input.check_id,
  criteria,
}));
`,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
}

test('helper dispatch persists state, mounts evidence separately, and reads pre-first-grade status', async () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-integration-'));
  const cfg = applianceState(root);
  const request = applianceRequest(cfg);
  const job = await submitGradingJob({
    loaded: cfg,
    request,
    requester: { agent: null, thread: 'qualification', task: 'task-10' },
    runner: fixtureRunner(cfg),
  });
  const persisted = readFileSync(
    join(cfg.paths.jobs, job.job_id, 'job.json'),
    'utf8',
  );
  expect(JSON.parse(persisted)).toMatchObject({
    kind: 'grade',
    grading_request: { run_paths: request.run_paths },
  });

  const mounts = {
    inputHostRoot: join(root, 'private-input'),
    inputContainerRoot: '/run/quorum/grading-input',
    gradesHostRoot: request.grades_root,
    gradesContainerRoot: '/run/quorum/grading-output',
  } as const;
  const evidenceMount = {
    evidenceHostRoot: join(root, 'private-evidence'),
    evidenceContainerRoot: '/run/quorum/grading-evidence',
  } as const;
  mkdirSync(mounts.inputHostRoot, { recursive: true });
  mkdirSync(mounts.gradesHostRoot, { recursive: true });
  mkdirSync(evidenceMount.evidenceHostRoot, { recursive: true });
  const containerArgs = gradingUpContainerArgs(
    cfg,
    mounts,
    null,
    evidenceMount,
  );
  expect(containerArgs).toContain('--grading-evidence');
  expect(containerArgs).toContain(evidenceMount.evidenceHostRoot);
  expect(containerArgs).toContain('--grading-output');

  const containerSource = '/run/quorum/grading-input/source-0/retained-run';
  updatePreGradeState(cfg, job.job_id, request, containerSource);
  const coverage = inspectGradingCoverage({
    root: request.grades_root,
    request,
    dispatch: readJobFromDisk(cfg, job.job_id).grading_dispatch,
    gradeDirs: [],
  });
  expect(coverage.error).toBeNull();
  expect(statusPayload(cfg, job.job_id)).toMatchObject({
    status: 'running',
    summary: { exit_code: null },
  });
  expect(showPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'running',
    grade_dirs: [],
    grades: [],
  });
  expect(costsPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'running',
    grades: [],
  });

  updateJob(cfg, job.job_id, (current) => ({
    ...current,
    status: 'failed',
    result: {
      exit_code: 1,
      summary: 'image build failed before grading',
    },
  }));
  expect(statusPayload(cfg, job.job_id)).toMatchObject({
    status: 'failed',
    appliance_failed: true,
    summary: { exit_code: 1 },
  });
  expect(showPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'failed',
    result: { exit_code: 1, summary: 'image build failed before grading' },
    grades: [],
  });
  expect(costsPayload(cfg, job.job_id, true)).toMatchObject({
    status: 'failed',
    exit_code: 1,
    grades: [],
  });

  updatePreGradeState(cfg, job.job_id, request, containerSource);

  const cancelled = await cancelJob(
    cfg,
    job.job_id,
    { run: () => ({ status: 0, stdout: '', stderr: '' }) },
    { graceMs: 0, pollIntervalMs: 1, processKill: () => {} },
  );
  expect(cancelled.status).toBe('lost');
  expect(cancelled.result.summary).toContain('terminal artifact');
});

function readJobFromDisk(
  cfg: LoadedApplianceStateConfig,
  jobId: string,
): import('../src/appliance/types.ts').JobRecord {
  return JSON.parse(
    readFileSync(join(cfg.paths.jobs, jobId, 'job.json'), 'utf8'),
  ) as import('../src/appliance/types.ts').JobRecord;
}

function updatePreGradeState(
  cfg: LoadedApplianceStateConfig,
  jobId: string,
  request: ApplianceGradeRequest,
  containerSource: string,
): void {
  const path = join(cfg.paths.jobs, jobId, 'job.json');
  const current = readJobFromDisk(cfg, jobId);
  writeFileSync(
    path,
    `${JSON.stringify({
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
        container_run_paths: [containerSource],
        refused_run_paths: [],
        grade_dirs: [],
      },
    })}\n`,
  );
}

function writeCancelledGrade(
  request: ApplianceGradeRequest,
  sourcePath: string,
): string {
  const gradeId = 'cancelled-grade';
  const gradeDir = join(request.grades_root, gradeId);
  mkdirSync(gradeDir, { recursive: true });
  writeFileSync(
    join(gradeDir, 'grade.json'),
    `${JSON.stringify({
      schema_version: 1,
      grade_id: gradeId,
      source: {
        key: sourcePath,
        path: sourcePath,
        run_id: 'retained-run',
        mode: 'legacy',
      },
      source_path: sourcePath,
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
  return gradeDir;
}

test('helper Commander dispatch persists a grade job and reads status, show, costs, and cancel', async () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-cli-'));
  const cfg = applianceState(root);
  const request = applianceRequest(cfg);
  const runner = fixtureRunner(cfg);
  const detached: string[] = [];
  const actions = createApplianceActions({
    loadStateConfig: () => cfg,
    loadCredentialConfig: () => cfg as unknown as LoadedApplianceConfig,
    commandRunner: runner,
    spawnDetachedWorker: (_loaded, jobId) => {
      detached.push(jobId);
      return { host_pid: 999_999, host_pgid: 999_999 };
    },
    runWorker: async () => undefined,
  });

  const invoke = async (argv: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exits: number[] = [];
    const program = createApplianceProgram({
      loadConfig: () => cfg,
      commandRunner: runner,
      actions,
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      setExitCode: (code) => exits.push(code),
    });
    await program.parseAsync(['node', 'evals-appliance', ...argv]);
    return {
      payload: JSON.parse(stdout.join('')) as Record<string, unknown>,
      stderr,
      exits,
    };
  };

  const submitted = await invoke([
    'grade',
    request.run_paths[0] ?? '',
    '--grader',
    request.recipe_path,
    '--detach',
    '--json',
  ]);
  expect(submitted.payload).toMatchObject({ ok: true, kind: 'grade' });
  expect(submitted.exits).toEqual([]);
  expect(detached).toHaveLength(1);
  const jobId = detached[0];
  expect(jobId).toBeString();
  const persisted = readJobFromDisk(cfg, jobId ?? '');
  expect(persisted).toMatchObject({
    kind: 'grade',
    grading_request: { run_paths: request.run_paths },
  });

  const containerSource = '/run/quorum/grading-input/source-0/retained-run';
  updatePreGradeState(cfg, jobId ?? '', request, containerSource);
  const status = await invoke(['status', jobId ?? '', '--json']);
  expect(status.payload).toMatchObject({
    ok: true,
    status: 'running',
    job: { status: 'running', grade_dirs: [] },
  });
  const show = await invoke(['show', jobId ?? '', '--json']);
  expect(show.payload).toMatchObject({
    ok: true,
    status: 'running',
    grade_dirs: [],
    grades: [],
  });
  const costs = await invoke(['costs', jobId ?? '', '--json']);
  expect(costs.payload).toMatchObject({
    ok: true,
    status: 'running',
    grades: [],
  });

  const gradeDir = writeCancelledGrade(request, containerSource);
  updateJob(cfg, jobId ?? '', (current) => ({
    ...current,
    artifacts: { ...current.artifacts, grade_dirs: [gradeDir] },
    grading_dispatch: {
      ...current.grading_dispatch!,
      grade_dirs: [gradeDir],
    },
  }));
  const cancelled = await invoke(['cancel', jobId ?? '', '--json']);
  expect(cancelled.payload).toMatchObject({
    ok: true,
    status: 'cancelled',
    result: { exit_code: 130 },
  });
  expect(cancelled.stderr).toEqual([]);
});

test('credentialed loopback checkers receive isolated projected keys in real child processes', async () => {
  const fixture = createGradingFixture();
  const root = fixture.root;
  const cfg = applianceState(root);
  const rubricPath = writeCredentialRubric(root);
  const checkerPath = join(root, 'credential-checker.mjs');
  writeCredentialChecker(checkerPath);
  const observed = new Map<string, string | null>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const checkId = request.headers.get('x-check-id');
      if (checkId === null)
        return new Response('missing check id', { status: 400 });
      observed.set(checkId, request.headers.get('authorization'));
      return Response.json({ ok: true });
    },
  });
  const scope: GradingCredentialScope = {
    schemaVersion: 1,
    kind: 'grading',
    agent: null,
    oauth: null,
    checks: [
      {
        check_id: 'deterministic',
        credential: null,
        api_key_env: null,
        api: null,
        model: null,
        endpoint: null,
      },
      {
        check_id: 'judge-a',
        credential: 'judge_a',
        api_key_env: 'JUDGE_A_KEY',
        api: 'openai-chat',
        model: 'fixture-a',
        endpoint: `http://127.0.0.1:${server.port}`,
      },
      {
        check_id: 'judge-b',
        credential: 'judge_b',
        api_key_env: 'JUDGE_B_KEY',
        api: 'openai-chat',
        model: 'fixture-b',
        endpoint: `http://127.0.0.1:${server.port}`,
      },
    ],
  };
  const privateRoot = join(root, 'private-grading');
  const material = stageGradingCredentials({
    loaded: cfg,
    scope,
    bundleEnv: { JUDGE_A_KEY: 'fixture-a', JUDGE_B_KEY: 'fixture-b' },
    stageRoot: privateRoot,
  });
  const recipePath = writeCredentialRecipe(
    root,
    checkerPath,
    rubricPath,
    `http://127.0.0.1:${server.port}`,
  );
  const sourceInventory = inventoryFiles(fixture.runDir);
  const ambient = {
    JUDGE_A_KEY: envSnapshot()['JUDGE_A_KEY'],
    JUDGE_B_KEY: envSnapshot()['JUDGE_B_KEY'],
    SUBJECT_API_KEY: envSnapshot()['SUBJECT_API_KEY'],
    ANTHROPIC_API_KEY: envSnapshot()['ANTHROPIC_API_KEY'],
  };
  for (const [name, value] of Object.entries({
    JUDGE_A_KEY: 'ambient-a',
    JUDGE_B_KEY: 'ambient-b',
    SUBJECT_API_KEY: 'subject-secret',
    ANTHROPIC_API_KEY: 'subject-provider-secret',
  }))
    setProcessEnv(name, value);
  try {
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: join(root, 'credential-grades'),
      credentialsPath: join(root, 'unused-credentials.yaml'),
      gauntletBin: join(root, 'unused-gauntlet'),
      signal: new AbortController().signal,
      gradingCredentialScope: scope,
      gradingCredentialsDir: material.privateRoot,
    });
    const [grade] = grades;
    expect(grade?.status).toBe('completed');
    expect(grade?.summary).toBe('pass');
    expect(grade?.criteria.map((row) => row.criterion_id)).toEqual([
      'criterion-001',
      'criterion-002',
      'criterion-003',
    ]);
    const gradeRoot = join(root, 'credential-grades', grade!.grade_id);
    const environments = new Map(
      ['deterministic', 'judge-a', 'judge-b'].map((checkId) => [
        checkId,
        JSON.parse(
          readFileSync(
            join(gradeRoot, 'checks', checkId, 'artifacts', 'environment.json'),
            'utf8',
          ),
        ) as {
          pid: number;
          check_id: string;
          selected: string | null;
          judge_a: string | null;
          judge_b: string | null;
          subject: string | null;
          anthropic: string | null;
        },
      ]),
    );
    expect(environments.get('deterministic')).toMatchObject({
      selected: null,
      judge_a: null,
      judge_b: null,
      subject: null,
      anthropic: null,
    });
    expect(environments.get('judge-a')).toMatchObject({
      selected: 'fixture-a',
      judge_a: null,
      judge_b: null,
      subject: null,
      anthropic: null,
    });
    expect(environments.get('judge-b')).toMatchObject({
      selected: 'fixture-b',
      judge_a: null,
      judge_b: null,
      subject: null,
      anthropic: null,
    });
    const pids = [...environments.values()].map(
      (environment) => environment.pid,
    );
    expect(new Set(pids).size).toBe(3);
    expect(observed.get('judge-a')).toBe('Bearer fixture-a');
    expect(observed.get('judge-b')).toBe('Bearer fixture-b');
    expect(observed.has('deterministic')).toBe(false);
    assertInventory(fixture.runDir, sourceInventory);
    expect(existsSync(join(privateRoot, 'judge-a.json'))).toBe(true);
    expect(existsSync(join(privateRoot, 'judge-b.json'))).toBe(true);
  } finally {
    for (const [name, value] of Object.entries(ambient)) {
      if (value === undefined) deleteProcessEnv(name);
      else setProcessEnv(name, value);
    }
    await server.stop(true);
    fixture.cleanup();
  }
});
