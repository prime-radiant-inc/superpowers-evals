import { expect, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
import { deleteProcessEnv, envSnapshot, setProcessEnv } from '../src/env.ts';
import { evidenceDigest } from '../src/grading/files.ts';
import {
  prepareRetainedInput,
  stageRetainedSourceProjection,
} from '../src/grading/input.ts';
import {
  gradeRetainedRuns,
  readGradingCredentialEnvironment,
  validateGradingEvidenceManifest,
  verifyGradingEvidenceMirror,
} from '../src/grading/service.ts';
import { allocateGrade } from '../src/grading/store.ts';
import { writeAttemptManifest } from '../src/runner/manifest.ts';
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

const DETERMINISTIC_SCOPE = (checkId = 'check-001'): GradingCredentialScope =>
  GradingCredentialScopeSchema.parse({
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

function prepareEvidenceMirror(
  root: string,
  sourcePaths: readonly string[],
): {
  mirrorRoot: string;
  entries: {
    source_path: string;
    evidence_path: string;
    sha256: string;
  }[];
} {
  const mirrorRoot = join(root, 'evidence-mirror');
  const prepRoot = join(root, 'mirror-preparation-grades');
  mkdirSync(mirrorRoot, { recursive: true });
  mkdirSync(prepRoot, { recursive: true });
  const entries = sourcePaths.map((sourcePath, index) => {
    const allocation = allocateGrade(prepRoot, sourcePath);
    const input = prepareRetainedInput(sourcePath, allocation);
    const evidencePath = `source-${index}`;
    cpSync(input.root, join(mirrorRoot, evidencePath), { recursive: true });
    return {
      source_path: resolve(sourcePath),
      evidence_path: evidencePath,
      sha256: evidenceDigest(input.files),
    };
  });
  writeFileSync(
    join(mirrorRoot, 'manifest.json'),
    `${JSON.stringify({ schema_version: 1, inputs: entries })}\n`,
  );
  return { mirrorRoot, entries };
}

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

test('grading service keeps one validated evidence manifest across two sources', async () => {
  const fixture = createGradingFixture();
  try {
    const secondRun = join(fixture.root, 'second-run');
    cpSync(fixture.runDir, secondRun, { recursive: true });
    const sourcePaths = [fixture.runDir, secondRun].map((path) =>
      resolve(path),
    );
    const mirror = prepareEvidenceMirror(fixture.root, sourcePaths);
    const grades = await gradeRetainedRuns({
      runPaths: sourcePaths,
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
      gradingCredentialScope: DETERMINISTIC_SCOPE(),
      gradingEvidence: { root: mirror.mirrorRoot },
      gradingContainer: true,
    });
    expect(grades).toHaveLength(2);
    expect(grades.map((grade) => grade.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(grades.map((grade) => grade.summary)).toEqual(['pass', 'pass']);
  } finally {
    fixture.cleanup();
  }
});

test('grading service consumes an explicitly bound staged source context', async () => {
  const fixture = createGradingFixture();
  try {
    const campaign = {
      campaign_id: 'campaign-container-projection',
      comparison_id: 'comparison-container-projection',
      block_id: 'block-container-projection',
      sample_id: 'sample-container-projection',
      execution_attempt_id: 'attempt-container-projection',
    };
    const verdictPath = join(fixture.runDir, 'verdict.json');
    const verdict = JSON.parse(readFileSync(verdictPath, 'utf8')) as Record<
      string,
      unknown
    >;
    verdict['campaign'] = campaign;
    writeFileSync(verdictPath, `${JSON.stringify(verdict)}\n`);
    mkdirSync(join(fixture.runDir, 'home', '.codex', 'sessions'), {
      recursive: true,
    });
    writeFileSync(
      join(fixture.runDir, 'home', '.codex', 'sessions', 'rollout.jsonl'),
      '{"type":"session_meta"}\n',
    );
    writeAttemptManifest(fixture.runDir, campaign);

    const stagedSource = join(fixture.root, 'container-staged-source');
    const projection = stageRetainedSourceProjection(
      fixture.runDir,
      stagedSource,
    );
    const prepRoot = join(fixture.root, 'container-stage-preparation');
    mkdirSync(prepRoot, { recursive: true });
    const input = prepareRetainedInput(
      stagedSource,
      allocateGrade(prepRoot, stagedSource),
      projection.context,
    );
    const mirrorRoot = join(fixture.root, 'container-stage-mirror');
    const evidencePath = 'source-0';
    mkdirSync(mirrorRoot, { recursive: true });
    cpSync(input.root, join(mirrorRoot, evidencePath), { recursive: true });
    writeFileSync(
      join(mirrorRoot, 'manifest.json'),
      `${JSON.stringify({
        schema_version: 1,
        inputs: [
          {
            source_path: resolve(stagedSource),
            evidence_path: evidencePath,
            sha256: input.sha256,
            source_context_path: projection.context.path,
            source_context_sha256: projection.context.sha256,
          },
        ],
      })}\n`,
    );

    const grades = await gradeRetainedRuns({
      runPaths: [stagedSource],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
      gradingCredentialScope: DETERMINISTIC_SCOPE(),
      gradingEvidence: { root: mirrorRoot },
      gradingContainer: true,
    });

    expect(grades[0]?.status).toBe('completed');
    expect(grades[0]?.summary).toBe('pass');
    expect(input.provenance['authentication']).toBe('attempt-manifest');
    expect(input.files.map((file) => file.path)).toContain(
      'raw-sessions/codex/rollout.jsonl',
    );
  } finally {
    fixture.cleanup();
  }
});

test('grading service refuses an extra evidence manifest source before checker launch', async () => {
  const fixture = createGradingFixture();
  try {
    const secondRun = join(fixture.root, 'second-run');
    cpSync(fixture.runDir, secondRun, { recursive: true });
    const sourcePaths = [fixture.runDir, secondRun].map((path) =>
      resolve(path),
    );
    const mirror = prepareEvidenceMirror(fixture.root, sourcePaths);
    const extraPath = join(mirror.mirrorRoot, 'extra-source');
    cpSync(
      join(mirror.mirrorRoot, mirror.entries[0]!.evidence_path),
      extraPath,
      {
        recursive: true,
      },
    );
    const extraSource = '/run/quorum/grading-input/unselected-source';
    writeFileSync(
      join(mirror.mirrorRoot, 'manifest.json'),
      `${JSON.stringify({
        schema_version: 1,
        inputs: [
          ...mirror.entries,
          {
            source_path: extraSource,
            evidence_path: 'extra-source',
            sha256: mirror.entries[0]!.sha256,
          },
        ],
      })}\n`,
    );
    const grades = await gradeRetainedRuns({
      runPaths: sourcePaths,
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
      gradingCredentialScope: DETERMINISTIC_SCOPE(),
      gradingEvidence: { root: mirror.mirrorRoot },
      gradingContainer: true,
    });
    expect(grades).toHaveLength(2);
    expect(grades.map((grade) => grade.status)).toEqual(['refused', 'refused']);
    expect(grades.every((grade) => grade.checks.length === 0)).toBe(true);
    expect(grades[0]?.error).toContain('source coverage');
  } finally {
    fixture.cleanup();
  }
});

test('grading service rejects a mirror digest mismatch for the selected source', () => {
  const fixture = createGradingFixture();
  try {
    const sourcePath = resolve(fixture.runDir);
    const mirror = prepareEvidenceMirror(fixture.root, [sourcePath]);
    const allocation = allocateGrade(
      join(fixture.root, 'direct-grade'),
      sourcePath,
    );
    const input = prepareRetainedInput(sourcePath, allocation);
    const entries = mirror.entries.map((entry) => ({
      ...entry,
      sha256: 'b'.repeat(64),
    }));
    writeFileSync(
      join(mirror.mirrorRoot, 'manifest.json'),
      `${JSON.stringify({ schema_version: 1, inputs: entries })}\n`,
    );
    expect(() =>
      verifyGradingEvidenceMirror({
        binding: { root: mirror.mirrorRoot },
        sourcePath,
        input,
      }),
    ).toThrow(/digest does not match/);
  } finally {
    fixture.cleanup();
  }
});

test('grading service refuses a missing evidence mirror before checker launch', async () => {
  const fixture = createGradingFixture();
  try {
    const mirrorRoot = join(fixture.root, 'missing-evidence-mirror');
    mkdirSync(mirrorRoot, { recursive: true });
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
      gradingCredentialScope: DETERMINISTIC_SCOPE(),
      gradingEvidence: { root: mirrorRoot },
      gradingContainer: true,
    });
    expect(grades[0]?.status).toBe('refused');
    expect(grades[0]?.checks).toEqual([]);
    expect(grades[0]?.error).toContain('manifest is missing');
  } finally {
    fixture.cleanup();
  }
});

test('grading service refuses a digest-mismatched evidence mirror before checker launch', async () => {
  const fixture = createGradingFixture();
  try {
    const sourcePath = resolve(fixture.runDir);
    const mirror = prepareEvidenceMirror(fixture.root, [sourcePath]);
    writeFileSync(
      join(mirror.mirrorRoot, 'manifest.json'),
      `${JSON.stringify({
        schema_version: 1,
        inputs: mirror.entries.map((entry) => ({
          ...entry,
          sha256: 'f'.repeat(64),
        })),
      })}\n`,
    );
    const grades = await gradeRetainedRuns({
      runPaths: [fixture.runDir],
      recipePath: fixture.recipePath,
      gradesRoot: fixture.gradesRoot,
      credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
      gauntletBin: 'gauntlet',
      signal: new AbortController().signal,
      gradingCredentialScope: DETERMINISTIC_SCOPE(),
      gradingEvidence: { root: mirror.mirrorRoot },
      gradingContainer: true,
    });
    expect(grades[0]?.status).toBe('refused');
    expect(grades[0]?.checks).toEqual([]);
    expect(grades[0]?.error).toContain('digest');
  } finally {
    fixture.cleanup();
  }
});

test('occupied grading credential stage refuses without deleting existing material', () => {
  const root = mkdtempSync(join(tmpdir(), 'appliance-grading-occupied-'));
  const loaded = loadedFixture(root);
  const stageRoot = join(root, 'private-grading');
  const first = stageGradingCredentials({
    loaded,
    scope: SCOPE,
    bundleEnv: { JUDGE_A_KEY: 'fixture-a', JUDGE_B_KEY: 'fixture-b' },
    stageRoot,
  });
  const firstPath = first.checkerEnvFiles['judge-a'] ?? '';
  const before = readFileSync(firstPath, 'utf8');
  expect(() =>
    stageGradingCredentials({
      loaded,
      scope: SCOPE,
      bundleEnv: { JUDGE_A_KEY: 'replacement-a', JUDGE_B_KEY: 'replacement-b' },
      stageRoot,
    }),
  ).toThrow(/must be empty/);
  expect(readFileSync(firstPath, 'utf8')).toBe(before);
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
        'const isolated = process.env.QUORUM_CHECK_API_KEY === "fixture-a" && !process.env.JUDGE_B_KEY && !process.env.SUBJECT_API_KEY && !process.env.QUORUM_GRADING_CREDENTIALS_DIR && !process.env.QUORUM_GRADING_CONTAINER && !process.env.QUORUM_GRADING_EVIDENCE_MANIFEST;',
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
    const mirror = prepareEvidenceMirror(fixture.root, [
      resolve(fixture.runDir),
    ]);
    const controls = [
      'QUORUM_GRADING_CREDENTIALS_DIR',
      'QUORUM_GRADING_CONTAINER',
      'QUORUM_GRADING_EVIDENCE_MANIFEST',
    ];
    const previous = new Map(
      controls.map((name) => [name, envSnapshot()[name]]),
    );
    try {
      for (const name of controls)
        setProcessEnv(name, 'hostile-parent-control');
      const grades = await gradeRetainedRuns({
        runPaths: [fixture.runDir],
        recipePath,
        gradesRoot: fixture.gradesRoot,
        credentialsPath: join(fixture.root, 'missing-credentials.yaml'),
        gauntletBin: 'gauntlet',
        signal: new AbortController().signal,
        gradingCredentialScope: scope,
        gradingCredentialsDir: material.privateRoot,
        gradingEvidence: { root: mirror.mirrorRoot },
        gradingContainer: true,
      });
      expect(grades[0]?.status).toBe('completed');
      expect(grades[0]?.summary).toBe('pass');
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) deleteProcessEnv(name);
        else setProcessEnv(name, value);
      }
    }
  } finally {
    fixture.cleanup();
  }
});
