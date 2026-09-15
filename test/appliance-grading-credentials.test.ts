import { expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type GradingEvidenceMount,
  gradingUpContainerArgs,
} from '../src/appliance/container.ts';
import { stageGradingCredentials } from '../src/appliance/grading-credentials.ts';
import type { LoadedApplianceStateConfig } from '../src/appliance/types.ts';
import {
  type GradingCredentialScope,
  GradingCredentialScopeSchema,
  type GradingMounts,
} from '../src/appliance/types.ts';
import {
  gradeRetainedRuns,
  readGradingCredentialEnvironment,
  validateGradingEvidenceManifest,
} from '../src/grading/service.ts';
import { createGradingFixture } from './grading-fixture.ts';

function loadedFixture(root: string): LoadedApplianceStateConfig {
  for (const dir of ['evals/results', 'superpowers', 'gauntlet', 'state']) {
    mkdirSync(join(root, dir), { recursive: true });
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

const SCOPE: GradingCredentialScope = {
  schemaVersion: 1,
  kind: 'grading',
  agent: null,
  oauth: null,
  checks: [
    {
      check_id: 'judge-a',
      credential: 'judge_a',
      api_key_env: 'JUDGE_A_KEY',
      api: 'openai-chat',
      model: 'fixture-a',
      endpoint: 'https://grader.example/a',
    },
    {
      check_id: 'judge-b',
      credential: 'judge_b',
      api_key_env: 'JUDGE_B_KEY',
      api: 'openai-chat',
      model: 'fixture-b',
      endpoint: 'https://grader.example/b',
    },
  ],
};

test('grading scope stages one private checker env map per frozen credential', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-credentials-'));
  const loaded = loadedFixture(root);
  const stageRoot = join(root, 'private-grading');
  const material = stageGradingCredentials({
    loaded,
    scope: SCOPE,
    bundleEnv: {
      JUDGE_A_KEY: 'fixture-a',
      JUDGE_B_KEY: 'fixture-b',
    },
    stageRoot,
  });

  expect(GradingCredentialScopeSchema.parse(material.scope)).toEqual(SCOPE);
  expect(material.privateRoot).toBe(stageRoot);
  expect(material.checkerEnvFiles).toEqual({
    'judge-a': join(stageRoot, 'judge-a.json'),
    'judge-b': join(stageRoot, 'judge-b.json'),
  });
  const firstCheckerEnv = JSON.parse(
    readFileSync(material.checkerEnvFiles['judge-a'] ?? '', 'utf8'),
  ) as Record<string, string>;
  const secondCheckerEnv = JSON.parse(
    readFileSync(material.checkerEnvFiles['judge-b'] ?? '', 'utf8'),
  ) as Record<string, string>;
  expect(firstCheckerEnv['QUORUM_CHECK_API_KEY']).toBe('fixture-a');
  expect(secondCheckerEnv['QUORUM_CHECK_API_KEY']).toBe('fixture-b');
  expect(Object.values(firstCheckerEnv)).not.toContain('fixture-b');
  expect(Object.values(secondCheckerEnv)).not.toContain('fixture-a');
  expect(firstCheckerEnv).not.toHaveProperty('SUBJECT_API_KEY');
  expect(firstCheckerEnv).not.toHaveProperty('JUDGE_B_KEY');
  expect(secondCheckerEnv).not.toHaveProperty('JUDGE_A_KEY');
});

test('credential-free grading scope writes no private material', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-empty-'));
  const loaded = loadedFixture(root);
  const stageRoot = join(root, 'private-grading');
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
    ],
  };
  const material = stageGradingCredentials({
    loaded,
    scope,
    bundleEnv: {},
    stageRoot,
  });
  expect(material.checkerEnvFiles).toEqual({});
});

test('grading scope rejects a secret value in its public source-name field', () => {
  expect(() =>
    GradingCredentialScopeSchema.parse({
      ...SCOPE,
      checks: [
        {
          ...SCOPE.checks[0],
          api_key_env: 'fixture-a',
        },
      ],
    }),
  ).toThrow();
});

test('grading scope rejects a checker id that could escape its private root', () => {
  expect(() =>
    GradingCredentialScopeSchema.parse({
      ...SCOPE,
      checks: [{ ...SCOPE.checks[0]!, check_id: '../judge-a' }],
    }),
  ).toThrow();
});

test('grading scope rejects duplicate checker ids at the durable schema boundary', () => {
  expect(() =>
    GradingCredentialScopeSchema.parse({
      ...SCOPE,
      checks: [SCOPE.checks[0]!, SCOPE.checks[0]!],
    }),
  ).toThrow();
});

test('grading scope rejects credential metadata without a selected credential', () => {
  expect(() =>
    GradingCredentialScopeSchema.parse({
      ...SCOPE,
      checks: [
        {
          check_id: 'deterministic',
          credential: null,
          api_key_env: 'JUDGE_A_KEY',
          api: 'openai-chat',
          model: 'fixture-a',
          endpoint: null,
        },
      ],
    }),
  ).toThrow();
});

test('grading service reads only the frozen checker JSON projection', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-service-'));
  const loaded = loadedFixture(root);
  const material = stageGradingCredentials({
    loaded,
    scope: SCOPE,
    bundleEnv: { JUDGE_A_KEY: 'fixture-a', JUDGE_B_KEY: 'fixture-b' },
    stageRoot: join(root, 'private-grading'),
  });
  expect(
    readGradingCredentialEnvironment({
      directory: material.privateRoot,
      scope: SCOPE,
      checkId: 'judge-a',
    }),
  ).toEqual({ QUORUM_CHECK_API_KEY: 'fixture-a' });
  expect(() =>
    readGradingCredentialEnvironment({
      directory: material.privateRoot,
      scope: SCOPE,
      checkId: 'unknown',
    }),
  ).toThrow();
});

test('grading wrapper arguments bind retained input read-only and output writable', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-mounts-'));
  const loaded = loadedFixture(root);
  const output = join(root, 'grades');
  const input = join(root, 'retained-input');
  const credentials = join(root, 'private-grading');
  mkdirSync(output, { recursive: true });
  mkdirSync(input, { recursive: true });
  mkdirSync(credentials, { recursive: true });
  const mounts: GradingMounts = {
    inputHostRoot: input,
    inputContainerRoot: '/run/quorum/grading-input',
    gradesHostRoot: output,
    gradesContainerRoot: '/run/quorum/grading-output',
  };
  const args = gradingUpContainerArgs(loaded, mounts, credentials);
  expect(args).toContain('--grading-input');
  expect(args).toContain('--grading-output');
  expect(args).toContain('--grading-credentials');
});

test('grading wrapper arguments bind a separate normalized evidence mirror read-only', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-evidence-'));
  const loaded = loadedFixture(root);
  const output = join(root, 'grades');
  const input = join(root, 'retained-input');
  const evidence = join(root, 'evidence-mirror');
  mkdirSync(output, { recursive: true });
  mkdirSync(input, { recursive: true });
  mkdirSync(evidence, { recursive: true });
  const mounts: GradingMounts = {
    inputHostRoot: input,
    inputContainerRoot: '/run/quorum/grading-input',
    gradesHostRoot: output,
    gradesContainerRoot: '/run/quorum/grading-output',
  };
  const evidenceMount: GradingEvidenceMount = {
    evidenceHostRoot: evidence,
    evidenceContainerRoot: '/run/quorum/grading-evidence',
  };
  const args = gradingUpContainerArgs(loaded, mounts, null, evidenceMount);
  expect(args).toEqual([
    '--name',
    'quorum-appliance',
    '--superpowers-root',
    join(root, 'superpowers'),
    '--grading-input',
    input,
    '--grading-output',
    output,
    '--grading-evidence',
    evidence,
    'up',
  ]);
});

test('grading evidence manifest requires exact selected source coverage', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-manifest-'));
  const source = '/run/quorum/grading-input/run-a';
  const digest = 'a'.repeat(64);
  const manifestPath = join(root, 'manifest.json');
  mkdirSync(join(root, 'run-a'), { recursive: true });
  writeFileSync(
    manifestPath,
    `${JSON.stringify({
      schema_version: 1,
      inputs: [{ source_path: source, evidence_path: 'run-a', sha256: digest }],
    })}\n`,
  );
  expect(() =>
    validateGradingEvidenceManifest({
      root,
      sourcePaths: [source],
    }),
  ).not.toThrow();
  expect(() =>
    validateGradingEvidenceManifest({
      root,
      sourcePaths: [source, '/run/quorum/grading-input/run-b'],
    }),
  ).toThrow();
});

test('grading service consumes private checker transport without a credentials registry', async () => {
  const fixture = createGradingFixture();
  try {
    const checkerPath = join(fixture.root, 'checkers', 'transport.mjs');
    writeFileSync(
      checkerPath,
      [
        '#!/usr/bin/env bun',
        'const input = JSON.parse(await Bun.file(process.env.QUORUM_CHECK_INPUT).text());',
        'const isolated = process.env.QUORUM_CHECK_API_KEY === "fixture-a" && !process.env.JUDGE_B_KEY && !process.env.SUBJECT_API_KEY && !process.env.QUORUM_GRADING_CREDENTIALS_DIR && !process.env.QUORUM_GRADING_CONTAINER;',
        'const criteria = input.criteria.map((criterion) => ({ criterion_id: criterion.criterion_id, verdict: isolated ? "pass" : "fail", observation: "Transport checked", basis: "Private projection", limitations: "", evidence: [{ kind: "input", path: "output/review.txt" }] }));',
        'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
      ].join('\n'),
      { mode: 0o755 },
    );
    chmodSync(checkerPath, 0o755);
    const recipePath = join(fixture.root, 'transport-recipe.yaml');
    writeFileSync(
      recipePath,
      [
        'schema_version: 1',
        'name: transport-test',
        `rubric: ${fixture.rubricPath}`,
        'checks:',
        `  - id: judge-a\n    checker: ${checkerPath}\n    credential: judge_a\n    criteria: [criterion-001, criterion-002]\n    timeout_seconds: 5\n    config: {}`,
        '',
      ].join('\n'),
    );
    const scope: GradingCredentialScope = {
      schemaVersion: 1,
      kind: 'grading',
      agent: null,
      oauth: null,
      checks: [SCOPE.checks[0]!],
    };
    const loaded = loadedFixture(fixture.root);
    const material = stageGradingCredentials({
      loaded,
      scope,
      bundleEnv: { JUDGE_A_KEY: 'fixture-a' },
      stageRoot: join(fixture.root, 'private-grading'),
    });
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
      gradingCredentialScope: scope,
      gradingCredentialsDir: material.privateRoot,
    });
    expect(grades[0]?.status).toBe('completed');
    expect(grades[0]?.summary).toBe('pass');
  } finally {
    fixture.cleanup();
  }
});
