import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { GradingCredentialScope } from '../src/appliance/types.ts';
import type { PreparedGrade } from '../src/contracts/grading.ts';
import { deleteProcessEnv, setProcessEnv } from '../src/env.ts';
import { evidenceDigest } from '../src/grading/files.ts';
import type { RoleRecordStore } from '../src/grading/gauntlet.ts';
import {
  prepareConversationInput,
  prepareRetainedInput,
} from '../src/grading/input.ts';
import { parseRubric } from '../src/grading/recipe.ts';
import { gradeRetainedRuns, runPreparedGrade } from '../src/grading/service.ts';
import { allocateGrade, allocateInitialGrade } from '../src/grading/store.ts';
import { createGradingFixture } from './grading-fixture.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'index.ts');

const hash = (bytes: Buffer | string): string =>
  createHash('sha256').update(bytes).digest('hex');

function writeChecker(
  fixture: ReturnType<typeof createGradingFixture>,
  name: string,
  source: string,
): string {
  const path = join(fixture.root, 'checkers', name);
  writeFileSync(path, `#!/usr/bin/env bun\n${source}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function writeRecipe(
  fixture: ReturnType<typeof createGradingFixture>,
  name: string,
  checker: string,
  checks: string,
): string {
  const recipePath = join(fixture.root, name);
  writeFileSync(
    recipePath,
    [
      'schema_version: 1',
      'name: service-test',
      `rubric: ${fixture.rubricPath}`,
      'checks:',
      checks.replaceAll('$CHECKER', checker),
      '',
    ].join('\n'),
  );
  return recipePath;
}

function writeProviderGauntlet(
  fixture: ReturnType<typeof createGradingFixture>,
  evidenceBasename = 'review.txt',
): string {
  const path = join(fixture.root, 'provider-gauntlet.mjs');
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const command = process.argv[2];
const args = process.argv.slice(3);
const calls = ${JSON.stringify(join(fixture.root, 'provider-calls.log'))};
appendFileSync(calls, command + '\\n');
if (command === 'assess-contract') {
  process.stdout.write(JSON.stringify({ schema_version: 1, structured_criteria: true }));
  process.exit(0);
}
if (command !== 'assess') process.exit(2);
const out = args[args.indexOf('--out') + 1];
const rubricPath = args[0];
const evidenceIndexPath = args[args.indexOf('--evidence-index') + 1];
if (out === undefined || rubricPath === undefined || evidenceIndexPath === undefined) process.exit(2);
mkdirSync(out, { recursive: true });
const runId = basename(out);
if (process.env.ANTHROPIC_API_KEY === 'auth-error') {
  const provider = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } };
  writeFileSync(join(out, 'run.jsonl'), JSON.stringify({ type: 'run_error', error: { message: '401 ' + JSON.stringify(provider) } }) + '\\n');
  writeFileSync(join(out, 'assessment-completion.json'), JSON.stringify({ schema_version: 1, run_id: runId, status: 'errored', reason: 'provider rejected assessment', terminal_at: new Date().toISOString(), accepted_report_sha256: null }));
  process.exit(1);
}
const criteria = [...readFileSync(rubricPath, 'utf8').matchAll(/^- (.+)$/gm)].map((match) => match[1]);
const evidencePath = JSON.parse(readFileSync(evidenceIndexPath, 'utf8')).files.find((path) => path.endsWith(${JSON.stringify(evidenceBasename)}));
if (evidencePath === undefined) process.exit(2);
const result = { schemaVersion: 5, runId, scenario: 'fixture-review', status: 'pass', summary: 'Assessed', reasoning: 'Retained evidence', criteria: criteria.map((criterion) => ({ criterion, verdict: 'pass', evidence: evidencePath, observation: 'Observed retained output', basis: 'Compared against retained evidence', limitations: 'No additional limitations', references: [evidencePath] })), evidence: { screenshots: [], log: 'assessment.log' }, duration_ms: 1 };
const bytes = JSON.stringify(result);
writeFileSync(join(out, 'result.json'), bytes);
writeFileSync(join(out, 'assessment-completion.json'), JSON.stringify({ schema_version: 1, run_id: runId, status: 'completed', reason: 'Accepted report', terminal_at: new Date().toISOString(), accepted_report_sha256: await import('node:crypto').then(({ createHash }) => createHash('sha256').update(bytes).digest('hex')) }));
process.exit(0);
`,
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return path;
}

function passChecker(): string {
  return [
    'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
    'const criteria = input.criteria.map((criterion) => ({',
    "  criterion_id: criterion.criterion_id, verdict: 'pass',",
    "  observation: 'Observed retained output', basis: 'Compared against retained evidence', limitations: '',",
    "  evidence: [{ kind: 'input', path: 'output/review.txt', quote: 'Known defect identified' }],",
    '}));',
    'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
  ].join('\n');
}

test('legacy historical checks are readable and citable by both checker adapters', async () => {
  const fixture = createGradingFixture();
  try {
    const verdictPath = join(fixture.runDir, 'verdict.json');
    const verdict = JSON.parse(readFileSync(verdictPath, 'utf8')) as Record<
      string,
      unknown
    >;
    verdict['checks'] = [
      {
        check: 'file-contains',
        args: ['review.txt', 'Known defect'],
        negated: false,
        passed: true,
        detail: 'review.txt contains Known defect',
        phase: 'post',
      },
    ];
    writeFileSync(verdictPath, `${JSON.stringify(verdict)}\n`);
    const executable = writeChecker(
      fixture,
      'historical-checks.mjs',
      [
        "import { join } from 'node:path';",
        'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
        "const checks = JSON.parse(await Bun.file(join(input.evidence_root, 'checks.json')).text());",
        "if (checks[0]?.detail !== 'review.txt contains Known defect') process.exit(3);",
        'const criterion = input.criteria[0];',
        "process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria: [{ criterion_id: criterion.criterion_id, verdict: 'pass', observation: checks[0].detail, basis: 'Historical deterministic record', limitations: 'The retained record was not re-executed', evidence: [{ kind: 'input', path: 'checks.json', quote: checks[0].detail }] }] }));",
      ].join('\n'),
    );
    const gauntlet = writeProviderGauntlet(fixture, 'checks.json');
    const recipePath = join(fixture.root, 'historical-checks.yaml');
    writeFileSync(
      recipePath,
      [
        'schema_version: 1',
        'name: historical-check-evidence',
        `rubric: ${fixture.rubricPath}`,
        'checks:',
        '  - id: executable-checks',
        `    checker: ${executable}`,
        '    criteria: [criterion-001]',
        '    timeout_seconds: 5',
        '    config: {}',
        '  - id: gauntlet-checks',
        '    checker: gauntlet-assess',
        '    criteria: [criterion-002]',
        '    timeout_seconds: 30',
        '    config: {}',
        '',
      ].join('\n'),
    );

    const [grade] = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: gauntlet,
      signal: new AbortController().signal,
    });

    expect(grade?.checks.map((check) => check.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(
      grade?.checks.map((check) => check.result?.criteria[0]?.evidence[0]),
    ).toEqual([
      {
        kind: 'input',
        path: 'checks.json',
        quote: 'review.txt contains Known defect',
      },
      { kind: 'input', path: 'checks.json' },
    ]);
  } finally {
    fixture.cleanup();
  }
});

function deterministicGradingScope(): GradingCredentialScope {
  return {
    schemaVersion: 1,
    kind: 'grading',
    agent: null,
    oauth: null,
    checks: [
      {
        check_id: 'check-001',
        credential: null,
        api_key_env: null,
        api: null,
        model: null,
        endpoint: null,
      },
    ],
  };
}

function directMirror(
  fixture: ReturnType<typeof createGradingFixture>,
  input: PreparedGrade['input'],
): { root: string; sourcePath: string } {
  const root = join(fixture.root, 'direct-evidence-mirror');
  const sourcePath = resolve(fixture.runDir);
  mkdirSync(root, { recursive: true });
  cpSync(input.root, join(root, 'source'), { recursive: true });
  writeFileSync(
    join(root, 'manifest.json'),
    `${JSON.stringify({
      schema_version: 1,
      inputs: [
        {
          source_path: sourcePath,
          evidence_path: 'source',
          sha256: evidenceDigest(input.files),
        },
      ],
    })}\n`,
  );
  return { root, sourcePath };
}

function directPreparedGrade(
  fixture: ReturnType<typeof createGradingFixture>,
  checker: string,
): { prepared: PreparedGrade; mirror: { root: string; sourcePath: string } } {
  const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
  const input = prepareRetainedInput(fixture.runDir, allocation);
  const rubricBytes = readFileSync(fixture.rubricPath, 'utf8');
  const rubric = parseRubric(rubricBytes);
  const recipe = {
    schema_version: 1 as const,
    name: 'direct-container-grading',
    rubric: fixture.rubricPath,
    checks: [
      {
        id: 'check-001',
        checker,
        criteria: ['criterion-001', 'criterion-002'],
        timeout_seconds: 5,
        config: {},
      },
    ],
  };
  const source = readFileSync(checker);
  const prepared: PreparedGrade = {
    allocation,
    input,
    rubric,
    recipe,
    recipePath: join(fixture.root, 'direct-container-grading.yaml'),
    recipeBytes: 'direct container grading recipe\n',
    implementations: [
      {
        check_id: 'check-001',
        kind: 'executable',
        path: checker,
        sha256: hash(source),
        source_revision: null,
        runtime_version: 'bun-test',
      },
    ],
    connections: { 'check-001': null },
  };
  return { prepared, mirror: directMirror(fixture, input) };
}

test('normalizes assigned criteria to original rubric order for executable checkers', async () => {
  const fixture = createGradingFixture();
  try {
    const checker = writeChecker(
      fixture,
      'criterion-order.mjs',
      [
        'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
        "await Bun.write('criteria-order.json', JSON.stringify(input.criteria.map((criterion) => criterion.criterion_id)));",
        "const criteria = input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: 'pass', observation: 'Observed retained output', basis: 'Compared against retained evidence', limitations: '', evidence: [{ kind: 'input', path: 'output/review.txt' }] }));",
        'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
      ].join('\n'),
    );
    const recipePath = writeRecipe(
      fixture,
      'criterion-order.yaml',
      checker,
      '  - id: check-001\n    checker: $CHECKER\n    criteria: [criterion-002, criterion-001]\n    timeout_seconds: 5\n    config: {}',
    );
    const [grade] = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(grade?.status).toBe('completed');
    const order = JSON.parse(
      readFileSync(
        join(
          fixture.gradesRoot,
          grade?.grade_id ?? '',
          'checks',
          'check-001',
          'artifacts',
          'criteria-order.json',
        ),
        'utf8',
      ),
    ) as string[];
    expect(order).toEqual(['criterion-001', 'criterion-002']);
  } finally {
    fixture.cleanup();
  }
});

test('normalizes reversed full assignments for Gauntlet checkers', async () => {
  const fixture = createGradingFixture();
  try {
    const gauntlet = writeProviderGauntlet(fixture);
    const recipePath = writeRecipe(
      fixture,
      'gauntlet-criterion-order.yaml',
      'gauntlet-assess',
      '  - id: check-001\n    checker: $CHECKER\n    criteria: [criterion-002, criterion-001]\n    timeout_seconds: 30\n    config: {}',
    );
    const [grade] = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: gauntlet,
      signal: new AbortController().signal,
    });

    expect(grade?.checks[0]?.status).toBe('completed');
    expect(
      grade?.checks[0]?.result?.criteria.map((row) => row.criterion_id),
    ).toEqual(['criterion-001', 'criterion-002']);
    expect(
      grade?.checks[0]?.result?.criteria.map((row) => row.observation),
    ).toEqual(['Observed retained output', 'Observed retained output']);
  } finally {
    fixture.cleanup();
  }
});

for (const checkerKind of ['executable', 'gauntlet-assess'] as const) {
  test(`normalizes reversed subset assignments for ${checkerKind} checkers`, async () => {
    const fixture = createGradingFixture();
    try {
      writeFileSync(
        fixture.rubricPath,
        [
          '---',
          'id: fixture-review',
          'title: Retained review fixture',
          'status: ready',
          'tags: fixture, retained',
          '---',
          '',
          'Inspect the retained review output.',
          '',
          '## Acceptance Criteria',
          '- The review identifies the known defect',
          '- The review cites the inspected output',
          '- The review explains the remediation',
          '',
        ].join('\n'),
      );
      const executable = writeChecker(
        fixture,
        `subset-${checkerKind}.mjs`,
        [
          'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
          "await Bun.write('criteria-order.json', JSON.stringify(input.criteria));",
          "const criteria = input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: 'pass', observation: 'Observed retained output', basis: 'Compared against retained evidence', limitations: '', evidence: [{ kind: 'input', path: 'output/review.txt' }] }));",
          'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
        ].join('\n'),
      );
      const gauntlet = writeProviderGauntlet(fixture);
      const target =
        checkerKind === 'gauntlet-assess' ? 'gauntlet-assess' : executable;
      const recipePath = join(fixture.root, `subset-${checkerKind}.yaml`);
      writeFileSync(
        recipePath,
        [
          'schema_version: 1',
          'name: subset-order',
          `rubric: ${fixture.rubricPath}`,
          'checks:',
          '  - id: check-subset',
          `    checker: ${target}`,
          '    criteria: [criterion-003, criterion-001]',
          `    timeout_seconds: ${checkerKind === 'gauntlet-assess' ? 30 : 5}`,
          '    config: {}',
          '  - id: check-remainder',
          `    checker: ${executable}`,
          '    criteria: [criterion-002]',
          '    timeout_seconds: 5',
          '    config: {}',
          '',
        ].join('\n'),
      );
      const [grade] = await gradeRetainedRuns({
        runPaths: [fixture.runDir],
        recipePath,
        gradesRoot: fixture.gradesRoot,
        credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
        gauntletBin: gauntlet,
        signal: new AbortController().signal,
      });

      expect(grade?.checks[0]?.status).toBe('completed');
      expect(
        grade?.checks[0]?.result?.criteria.map((row) => row.criterion_id),
      ).toEqual(['criterion-001', 'criterion-003']);
      if (checkerKind === 'executable') {
        const observed = JSON.parse(
          readFileSync(
            join(
              fixture.gradesRoot,
              grade?.grade_id ?? '',
              'checks',
              'check-subset',
              'artifacts',
              'criteria-order.json',
            ),
            'utf8',
          ),
        ) as Array<{ criterion_id: string; text: string }>;
        expect(observed).toEqual([
          {
            criterion_id: 'criterion-001',
            text: 'The review identifies the known defect',
          },
          {
            criterion_id: 'criterion-003',
            text: 'The review explains the remediation',
          },
        ]);
      }
    } finally {
      fixture.cleanup();
    }
  });
}

function mutationCheckerSource(
  kind: 'durable' | 'mirror' | 'manifest',
): string {
  const mutation =
    kind === 'durable'
      ? "await Bun.write(join(process.env.DURABLE_ROOT, 'output/coding-agent-workdir/review.txt'), 'tampered durable\\n');"
      : kind === 'mirror'
        ? "await Bun.write(join(input.evidence_root, 'output/coding-agent-workdir/review.txt'), 'tampered mirror\\n');"
        : [
            "const manifestPath = join(process.env.MIRROR_ROOT, 'manifest.json');",
            'const manifest = JSON.parse(await Bun.file(manifestPath).text());',
            "manifest.inputs[0].evidence_path = 'alternate';",
            'await Bun.write(manifestPath, JSON.stringify(manifest));',
          ].join('\n');
  return [
    "import { join } from 'node:path';",
    'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
    mutation,
    'const evidence = input.inventory.find((file) => file.path.endsWith("review.txt"));',
    'const criteria = input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: "pass", observation: "mutation fixture", basis: "mutation fixture", limitations: "", evidence: [{ kind: "input", path: evidence.path }] }));',
    'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
  ].join('\n');
}

async function runDirectContainerMutation(
  kind: 'durable' | 'mirror' | 'manifest',
): Promise<Awaited<ReturnType<typeof runPreparedGrade>>> {
  const fixture = createGradingFixture();
  const checker = writeChecker(
    fixture,
    `${kind}-mutation.mjs`,
    mutationCheckerSource(kind),
  );
  const { prepared, mirror } = directPreparedGrade(fixture, checker);
  if (kind === 'manifest') {
    cpSync(join(mirror.root, 'source'), join(mirror.root, 'alternate'), {
      recursive: true,
    });
  }
  const environment: Record<string, string> = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: '/tmp',
    ...(kind === 'durable'
      ? { DURABLE_ROOT: prepared.input.root }
      : { MIRROR_ROOT: mirror.root }),
  };
  try {
    return await runPreparedGrade(prepared, {
      gauntletBin: 'gauntlet',
      envForCheck: () => environment,
      connectionForCheck: () => null,
      signal: new AbortController().signal,
      gradingCredentialScope: deterministicGradingScope(),
      gradingEvidence: { root: mirror.root },
      gradingContainer: true,
      gradingEvidenceSourcePaths: [mirror.sourcePath],
    });
  } finally {
    fixture.cleanup();
  }
}

test('container-mode grading rejects mutation of the durable retained snapshot', async () => {
  const outcome = await runDirectContainerMutation('durable');
  expect(outcome.grade.checks[0]?.status).toBe('errored');
  expect(outcome.grade.checks[0]?.error).toContain(
    'retained evidence changed during check-001',
  );
  expect(outcome.stopCause).toBe('evidence_mutation');
});

test('container-mode grading rejects mutation of the read-only evidence mirror', async () => {
  const outcome = await runDirectContainerMutation('mirror');
  expect(outcome.grade.checks[0]?.status).toBe('errored');
  expect(outcome.grade.checks[0]?.error).toContain(
    'retained evidence changed during check-001',
  );
  expect(outcome.stopCause).toBe('evidence_mutation');
});

test('container-mode grading rejects a manifest rebinding after checker execution', async () => {
  const outcome = await runDirectContainerMutation('manifest');
  expect(outcome.grade.checks[0]?.status).toBe('errored');
  expect(outcome.grade.checks[0]?.error).toContain(
    'manifest binding changed during grading',
  );
  expect(outcome.stopCause).toBe('evidence_mutation');
});

test('grades the same retained fixture twice without changing source bytes', async () => {
  const fixture = createGradingFixture();
  try {
    const before = hash(readFileSync(join(fixture.runDir, 'verdict.json')));
    const checker = writeChecker(
      fixture,
      'pass.mjs',
      ["import { appendFileSync } from 'node:fs';", passChecker()].join('\n'),
    );
    const recipePath = writeRecipe(
      fixture,
      'service-recipe.yaml',
      checker,
      '  - id: check-001\n    checker: $CHECKER\n    criteria: [criterion-001, criterion-002]\n    timeout_seconds: 5\n    config: {}',
    );
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(grades).toHaveLength(1);
    const first = grades[0];
    expect(first?.status).toBe('completed');
    expect(first?.summary).toBe('pass');
    expect(first?.criteria).toHaveLength(2);
    expect(
      first?.criteria.every(
        (row) => row.evidence[0]?.path === 'output/review.txt',
      ),
    ).toBe(true);

    writeFileSync(
      checker,
      `#!/usr/bin/env bun\nimport { appendFileSync } from 'node:fs';\n${passChecker().replaceAll("verdict: 'pass'", "verdict: 'fail'")}\n`,
      { mode: 0o755 },
    );
    chmodSync(checker, 0o755);
    const second = (
      await gradeRetainedRuns({
        runPaths: [fixture.runDir],
        recipePath,
        gradesRoot: fixture.gradesRoot,
        credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
        gauntletBin: 'gauntlet',
        signal: new AbortController().signal,
      })
    )[0];
    expect(second?.grade_id).not.toBe(first?.grade_id);
    expect(second?.summary).toBe('fail');
    expect(hash(readFileSync(join(fixture.runDir, 'verdict.json')))).toBe(
      before,
    );
    expect(first?.criteria).toHaveLength(2);
    expect(second?.criteria).toHaveLength(2);
    expect(existsSync(join(fixture.runDir, 'setup-ran'))).toBe(false);
    expect(existsSync(join(fixture.runDir, 'subject-ran'))).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test('retains a supported failing check beside a timed out check and preserves not-assessed rows', async () => {
  const fixture = createGradingFixture();
  try {
    const checker = writeChecker(
      fixture,
      'split-pass-fail.mjs',
      [
        'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
        "const fail = input.check_id === 'check-fail';",
        'const criteria = input.criteria.map((criterion) => ({',
        "  criterion_id: criterion.criterion_id, verdict: fail ? 'fail' : 'pass',",
        "  observation: fail ? 'Required finding is absent' : 'Observed retained output', basis: 'Compared against retained evidence', limitations: '',",
        "  evidence: [{ kind: 'input', path: 'output/review.txt' }],",
        '}));',
        "if (input.check_id === 'check-timeout') { setInterval(() => {}, 1000); }",
        'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
      ].join('\n'),
    );
    const recipePath = writeRecipe(
      fixture,
      'split-recipe.yaml',
      checker,
      [
        '  - id: check-timeout\n    checker: $CHECKER\n    criteria: [criterion-002]\n    timeout_seconds: 0.2\n    config: {}',
        '  - id: check-fail\n    checker: $CHECKER\n    criteria: [criterion-001]\n    timeout_seconds: 5\n    config: {}',
      ].join('\n'),
    );
    const [grade] = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(grade?.summary).toBe('fail');
    expect(grade?.checks.map((check) => check.status)).toEqual([
      'timed_out',
      'completed',
    ]);
    expect(grade?.criteria).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          criterion_id: 'criterion-001',
          verdict: 'fail',
        }),
        expect.objectContaining({
          criterion_id: 'criterion-002',
          verdict: 'not_assessed',
        }),
      ]),
    );
    const cli = spawnSync(
      'bun',
      [
        CLI,
        'grade',
        fixture.runDir,
        '--grader',
        recipePath,
        '--grades-root',
        join(fixture.root, 'cli-grades'),
        '--credentials-file',
        join(fixture.root, 'missing-credentials.yaml'),
      ],
      { encoding: 'utf8' },
    );
    expect(cli.status).toBe(2);
  } finally {
    fixture.cleanup();
  }
});

test('typed provider authentication stops later checks and selected sources', async () => {
  const first = createGradingFixture();
  const second = createGradingFixture();
  const keyName = 'TASK6_TEST_ANTHROPIC_KEY';
  const previousKey = Bun.env[keyName];
  setProcessEnv(keyName, 'auth-error');
  try {
    const checker = writeProviderGauntlet(first);
    const recipePath = writeRecipe(
      first,
      'provider-recipe.yaml',
      'gauntlet-assess',
      [
        '  - id: check-auth\n    checker: $CHECKER\n    credential: provider\n    criteria: [criterion-001]\n    timeout_seconds: 30\n    config: {}',
        '  - id: check-after\n    checker: $CHECKER\n    credential: provider\n    criteria: [criterion-002]\n    timeout_seconds: 30\n    config: {}',
      ].join('\n'),
    );
    const credentialsPath = join(first.root, 'credentials.yaml');
    writeFileSync(
      credentialsPath,
      [
        'provider:',
        '  model: anthropic.claude-sonnet-5',
        '  harnesses: [gauntlet]',
        '  api: anthropic',
        '  auth: api-key',
        `  api_key_env: ${keyName}`,
        '',
      ].join('\n'),
    );
    const grades = await gradeRetainedRuns({
      runPaths: [first.runDir, second.runDir],
      recipePath,
      gradesRoot: join(first.root, 'all-grades'),
      credentialsPath,
      gauntletBin: checker,
      signal: new AbortController().signal,
    });
    expect(grades).toHaveLength(2);
    expect(grades[0]?.checks.map((check) => check.status)).toEqual([
      'errored',
      'not_started',
    ]);
    expect(grades[0]?.error).toContain('provider rejected assessment');
    expect(grades[1]?.status).toBe('completed');
    expect(grades[1]?.error).toContain('provider rejected assessment');
    expect(grades[1]?.checks.map((check) => check.status)).toEqual([
      'not_started',
      'not_started',
    ]);
    const calls = readFileSync(join(first.root, 'provider-calls.log'), 'utf8')
      .trim()
      .split('\n');
    expect(calls).toEqual(['assess-contract', 'assess-contract', 'assess']);
    expect(calls.filter((call) => call === 'assess')).toHaveLength(1);
    expect(calls.filter((call) => call === 'assess-contract')).toHaveLength(2);
  } finally {
    if (previousKey === undefined) deleteProcessEnv(keyName);
    else setProcessEnv(keyName, previousKey);
    first.cleanup();
    second.cleanup();
  }
});

test('custom checker provider-like diagnostics remain per-check failures', async () => {
  const fixture = createGradingFixture();
  try {
    const checker = writeChecker(
      fixture,
      'diagnostic-then-pass.mjs',
      [
        'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
        "if (input.check_id === 'check-diagnostic') { process.stderr.write('authentication_error: invalid x-api-key'); process.exit(1); }",
        passChecker().replace(
          'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());\n',
          '',
        ),
      ].join('\n'),
    );
    const recipePath = writeRecipe(
      fixture,
      'diagnostic-recipe.yaml',
      checker,
      [
        '  - id: check-diagnostic\n    checker: $CHECKER\n    criteria: [criterion-001]\n    timeout_seconds: 30\n    config: {}',
        '  - id: check-after\n    checker: $CHECKER\n    criteria: [criterion-002]\n    timeout_seconds: 30\n    config: {}',
      ].join('\n'),
    );
    const [grade] = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
    });
    expect(grade?.status).toBe('completed');
    expect(grade?.checks.map((check) => check.status)).toEqual([
      'errored',
      'completed',
    ]);
  } finally {
    fixture.cleanup();
  }
});

test('initial compatibility copies settled external artifacts into its private grade', async () => {
  const fixture = createGradingFixture();
  const runDir = join(fixture.root, 'initial-run');
  mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
  mkdirSync(join(runDir, 'evidence', 'output'), { recursive: true });
  const rubricBytes = readFileSync(fixture.rubricPath, 'utf8');
  writeFileSync(join(runDir, 'conversation-input', 'rubric.md'), rubricBytes);
  writeFileSync(
    join(runDir, 'evidence', 'output', 'review.txt'),
    'Known defect identified\n',
  );
  writeFileSync(
    join(runDir, 'evidence', 'index.json'),
    JSON.stringify({ files: ['output/review.txt'] }),
  );
  const binary = join(fixture.root, 'fake-gauntlet.mjs');
  writeFileSync(
    binary,
    `#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const command = process.argv[2];
if (command === 'assess-contract') {
  process.stdout.write(JSON.stringify({ schema_version: 1, structured_criteria: true }));
  process.exit(0);
}
if (command !== 'assess') process.exit(2);
const args = process.argv.slice(3);
const output = args[args.indexOf('--out') + 1];
const rubricPath = args[0];
if (output === undefined || rubricPath === undefined) process.exit(2);
const runId = basename(output);
const scenario = runId.split('_')[0];
mkdirSync(output, { recursive: true });
const criteria = [...readFileSync(rubricPath, 'utf8').matchAll(/^- (.+)$/gm)].map((match) => match[1]);
const result = { schemaVersion: 5, runId, scenario, status: 'fail', summary: 'Assessed', reasoning: 'Retained evidence', criteria: criteria.map((criterion) => ({ criterion, verdict: 'fail', evidence: 'output/review.txt', observation: 'Required finding omitted', basis: 'Compared against retained evidence', limitations: 'Only retained evidence was available', references: ['output/review.txt'] })), evidence: { screenshots: [], log: 'assessment.log' }, duration_ms: 1 };
const bytes = JSON.stringify(result);
writeFileSync(join(output, 'result.json'), bytes);
writeFileSync(join(output, 'assessment-completion.json'), JSON.stringify({ schema_version: 1, run_id: runId, status: 'completed', reason: 'Accepted report', terminal_at: new Date().toISOString(), accepted_report_sha256: createHash('sha256').update(bytes).digest('hex') }));
process.exit(1);
`,
    { mode: 0o755 },
  );
  chmodSync(binary, 0o755);

  const allocation = allocateInitialGrade(runDir);
  const input = prepareConversationInput(runDir);
  const recipe = {
    schema_version: 1 as const,
    name: 'initial-compatibility',
    rubric: join(runDir, 'conversation-input', 'rubric.md'),
    checks: [
      {
        id: 'check-001',
        checker: 'gauntlet-assess',
        criteria: ['criterion-001', 'criterion-002'],
        timeout_seconds: 30,
        config: {},
      },
    ],
  };
  const rubric = parseRubric(rubricBytes);
  const source = readFileSync(binary);
  const prepared: PreparedGrade = {
    allocation,
    input,
    rubric,
    recipe,
    recipePath: join(fixture.root, 'initial-compatibility.yaml'),
    recipeBytes: 'initial recipe bytes\n',
    implementations: [
      {
        check_id: 'check-001',
        kind: 'gauntlet-assess',
        path: binary,
        sha256: hash(source),
        source_revision: null,
        runtime_version: 'bun-test',
      },
    ],
    connections: {
      'check-001': { model: 'offline', api: 'anthropic', endpoint: null },
    },
  };
  const runId = 'fixture-review_20260915T000000Z_abcd';
  const roleOutDir = `gauntlet-agent/results/${runId}`;
  const outputDir = join(runDir, roleOutDir);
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

  try {
    const outcome = await runPreparedGrade(prepared, {
      gauntletBin: binary,
      envForCheck: () => ({
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: '/tmp',
        FAKE_MODE: 'fail',
      }),
      connectionForCheck: () => ({
        model: 'offline',
        api: 'anthropic',
        endpoint: null,
      }),
      signal: new AbortController().signal,
      initialGauntlet: { roleStore, outputDir },
    });

    expect(outcome.grade.status).toBe('completed');
    expect(outcome.gauntlet?.role.out_dir).toBe(roleOutDir);
    expect(outcome.grade.checks[0]?.artifacts.length).toBeGreaterThan(0);
    expect(
      existsSync(
        join(
          allocation.gradeDir,
          'checks',
          'check-001',
          'artifacts',
          'result.json',
        ),
      ),
    ).toBe(true);
    expect(existsSync(join(outputDir, 'result.json'))).toBe(true);
    expect(
      existsSync(
        join(
          allocation.gradeDir,
          'checks',
          'check-001',
          roleOutDir,
          'result.json',
        ),
      ),
    ).toBe(false);
    expect(role.out_dir).toBe(roleOutDir);
  } finally {
    fixture.cleanup();
  }
});

test('initial grade samples parent cancellation at the publication boundary', async () => {
  const fixture = createGradingFixture();
  const runDir = join(fixture.root, 'initial-cancel-run');
  mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
  mkdirSync(join(runDir, 'evidence', 'output'), { recursive: true });
  const rubricBytes = readFileSync(fixture.rubricPath, 'utf8');
  writeFileSync(join(runDir, 'conversation-input', 'rubric.md'), rubricBytes);
  writeFileSync(
    join(runDir, 'evidence', 'output', 'review.txt'),
    'Known defect identified\n',
  );
  writeFileSync(
    join(runDir, 'evidence', 'index.json'),
    JSON.stringify({ files: ['output/review.txt'] }),
  );
  const binary = writeProviderGauntlet(fixture);
  const allocation = allocateInitialGrade(runDir);
  const input = prepareConversationInput(runDir);
  const rubric = parseRubric(rubricBytes);
  const recipe = {
    schema_version: 1 as const,
    name: 'initial-publication-cancel',
    rubric: join(runDir, 'conversation-input', 'rubric.md'),
    checks: [
      {
        id: 'check-001',
        checker: 'gauntlet-assess' as const,
        criteria: ['criterion-001', 'criterion-002'],
        timeout_seconds: 30,
        config: {},
      },
    ],
  };
  const source = readFileSync(binary);
  const prepared: PreparedGrade = {
    allocation,
    input,
    rubric,
    recipe,
    recipePath: join(fixture.root, 'initial-publication-cancel.yaml'),
    recipeBytes: 'initial publication cancel recipe\n',
    implementations: [
      {
        check_id: 'check-001',
        kind: 'gauntlet-assess',
        path: binary,
        sha256: hash(source),
        source_revision: null,
        runtime_version: 'bun-test',
      },
    ],
    connections: {
      'check-001': { model: 'offline', api: 'anthropic', endpoint: null },
    },
  };
  const runId = 'fixture-review_20260915T000000Z_abcd';
  const roleOutDir = `gauntlet-agent/results/${runId}`;
  const outputDir = join(runDir, roleOutDir);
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
  let stopRequested = false;
  let stopScheduled = false;
  const shouldStop = (): boolean => {
    if (!stopScheduled && role.finished_at !== null) {
      stopScheduled = true;
      queueMicrotask(() => {
        stopRequested = true;
      });
    }
    return stopRequested;
  };

  try {
    const outcome = await runPreparedGrade(prepared, {
      gauntletBin: binary,
      envForCheck: () => ({
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: '/tmp',
      }),
      connectionForCheck: () => ({
        model: 'offline',
        api: 'anthropic',
        endpoint: null,
      }),
      signal: new AbortController().signal,
      initialGauntlet: { roleStore, outputDir, shouldStop },
    });

    expect(outcome.grade.status).toBe('cancelled');
    expect(role.stop_cause).toBeNull();
  } finally {
    fixture.cleanup();
  }
});
