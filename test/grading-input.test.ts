import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { SpawnCommandRunner } from '../src/agents/command-runner.ts';
import { exportRuns } from '../src/export-runs/index.ts';
import {
  assertInventory,
  assertLogicalEvidence,
  copyRegularFiles,
  inventoryFiles,
} from '../src/grading/files.ts';
import {
  prepareConversationInput,
  prepareRetainedInput,
  RETAINED_SOURCE_CONTEXT_PATH,
  stageRetainedSourceProjection,
} from '../src/grading/input.ts';
import { allocateGrade } from '../src/grading/store.ts';
import { writeAttemptManifest } from '../src/runner/manifest.ts';
import { createGradingFixture } from './grading-fixture.ts';

test('legacy retained input copies output with relative paths and preserves unknown subject completion', () => {
  const fixture = createGradingFixture();
  try {
    writeFileSync(
      join(fixture.runDir, 'coding-agent-workdir', '.env'),
      'API_KEY=secret\n',
    );
    const before = inventoryFiles(fixture.runDir);
    const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const input = prepareRetainedInput(fixture.runDir, allocation);

    expect(input.source.mode).toBe('legacy');
    expect(input.completion).toBe('unknown');
    expect(input.files.some((file) => file.path === 'output/review.txt')).toBe(
      true,
    );
    expect(input.files.some((file) => file.path === 'output/.env')).toBe(false);
    expect(
      readFileSync(join(input.root, 'availability.json'), 'utf8'),
    ).toContain('credential-shaped retained files');
    expect(input.files.some((file) => file.path === 'availability.json')).toBe(
      true,
    );
    expect(existsSync(join(input.root, 'output/review.txt'))).toBe(true);
    expect(
      readFileSync(join(input.root, 'output/review.txt'), 'utf8'),
    ).toContain('Known defect identified');
    expect(
      readFileSync(
        join(fixture.runDir, 'coding-agent-workdir', 'review.txt'),
        'utf8',
      ),
    ).toContain('Known defect identified');
    assertInventory(fixture.runDir, before);
    assertLogicalEvidence(input.root, input.files);
  } finally {
    fixture.cleanup();
  }
});

test('legacy retained input emits sanitized historical checks as hash-bound evidence', () => {
  const fixture = createGradingFixture();
  try {
    const verdictPath = join(fixture.runDir, 'verdict.json');
    const verdict = JSON.parse(readFileSync(verdictPath, 'utf8')) as Record<
      string,
      unknown
    >;
    verdict['final'] = 'fail';
    verdict['final_reason'] = 'prior assessor final reasoning';
    verdict['gauntlet'] = {
      status: 'fail',
      summary: 'prior assessor summary',
      reasoning: 'prior assessor reasoning',
      run_id: 'prior-run',
    };
    verdict['checks'] = [
      {
        check: 'file-contains',
        args: ['review.txt', 'Known defect'],
        negated: false,
        passed: false,
        detail: 'review.txt did not contain Known defect',
        phase: 'post',
        score: 0.25,
        metrics: { matches: 0 },
        tags: ['retained'],
        notes: 'deterministic observation',
        prior_judgment: 'must not survive schema parsing',
      },
    ];
    writeFileSync(verdictPath, `${JSON.stringify(verdict)}\n`);
    const before = inventoryFiles(fixture.runDir);

    const allocation = allocateGrade(fixture.gradesRoot, fixture.runDir);
    const input = prepareRetainedInput(fixture.runDir, allocation);
    const checksBytes = readFileSync(join(input.root, 'checks.json'), 'utf8');
    const checks = JSON.parse(checksBytes) as typeof input.checks;

    expect(checks).toEqual([
      {
        check: 'file-contains',
        args: ['review.txt', 'Known defect'],
        negated: false,
        passed: false,
        detail: 'review.txt did not contain Known defect',
        phase: 'post',
        score: 0.25,
        metrics: { matches: 0 },
        tags: ['retained'],
        notes: 'deterministic observation',
      },
    ]);
    expect(input.checks).toEqual(checks);
    expect(input.files.map((file) => file.path)).toContain('checks.json');
    expect(checksBytes).not.toContain('prior assessor');
    expect(checksBytes).not.toContain('prior_judgment');
    expect(
      JSON.parse(readFileSync(join(input.root, 'availability.json'), 'utf8'))
        .files,
    ).toContainEqual({ path: 'checks.json', status: 'available' });
    assertInventory(fixture.runDir, before);
    assertLogicalEvidence(input.root, input.files);
  } finally {
    fixture.cleanup();
  }
});

test('inventory is sorted, preserves same basenames under separate directories, and refuses symlinks', () => {
  const fixture = createGradingFixture();
  try {
    mkdirSync(join(fixture.runDir, 'a'), { recursive: true });
    mkdirSync(join(fixture.runDir, 'b'), { recursive: true });
    writeFileSync(join(fixture.runDir, 'a', 'same.txt'), 'a');
    writeFileSync(join(fixture.runDir, 'b', 'same.txt'), 'b');
    const files = inventoryFiles(fixture.runDir);
    expect(files.map((file) => file.path)).toEqual(
      [...files.map((file) => file.path)].sort(),
    );
    expect(
      files.filter((file) => file.path.endsWith('/same.txt')),
    ).toHaveLength(2);

    symlinkSync(
      join(fixture.runDir, 'a', 'same.txt'),
      join(fixture.runDir, 'link.txt'),
    );
    expect(() => inventoryFiles(fixture.runDir)).toThrow(/symlink/);
  } finally {
    fixture.cleanup();
  }
});

test('conversation input uses the exact indexed evidence and retained rubric without executing old checks', () => {
  const fixture = createGradingFixture();
  try {
    const evidence = join(fixture.root, 'conversation-run', 'evidence');
    const runDir = join(fixture.root, 'conversation-run');
    mkdirSync(evidence, { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'visible/captures/answer.ansi', quote: 'done' },
      }),
    );
    mkdirSync(join(evidence, 'visible', 'captures'), { recursive: true });
    writeFileSync(join(evidence, 'visible', 'captures', 'answer.ansi'), 'done');
    writeFileSync(join(evidence, 'checks.json'), '[]');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({
        files: [
          'conversation.json',
          'checks.json',
          'visible/captures/answer.ansi',
        ],
      }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    writeFileSync(join(runDir, 'checks.sh'), 'touch old-checks-executed\n');

    const input = prepareConversationInput(runDir);
    expect(input.source.mode).toBe('conversation');
    expect(input.completion).toBe('completed');
    expect(input.files.map((file) => file.path)).toContain('conversation.json');
    expect(input.files.map((file) => file.path)).toContain('availability.json');
    expect(input.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(join(runDir, 'old-checks-executed'))).toBe(false);
    expect(readFileSync(join(evidence, 'index.json'), 'utf8')).toContain(
      'conversation.json',
    );
  } finally {
    fixture.cleanup();
  }
});

test('terminal conversation sources stay unchanged while snapshots derive availability and index', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'terminal-conversation');
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    mkdirSync(join(evidence, 'output'), { recursive: true });
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({
        files: ['conversation.json', 'output/answer.txt'],
      }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    writeFileSync(
      join(runDir, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );

    const before = inventoryFiles(evidence);
    const allocation = allocateGrade(fixture.gradesRoot, runDir);
    const input = prepareRetainedInput(runDir, allocation);

    expect(input.files.map((file) => file.path)).toContain('availability.json');
    expect(input.files.map((file) => file.path)).toContain('output/answer.txt');
    expect(inventoryFiles(evidence)).toEqual(before);
    expect(readFileSync(join(evidence, 'index.json'), 'utf8')).not.toContain(
      'availability.json',
    );
    assertLogicalEvidence(input.root, input.files);
    const availability = JSON.parse(
      readFileSync(join(input.root, 'availability.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(JSON.stringify(availability)).not.toContain(allocation.gradeId);
    expect(JSON.stringify(availability)).not.toContain(input.root);
  } finally {
    fixture.cleanup();
  }
});

test('retained source projection gives terminal conversations the same evidence despite omitted links', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'projected-conversation');
    const evidence = join(runDir, 'evidence');
    const campaign = {
      campaign_id: 'campaign-projected-conversation',
      comparison_id: 'comparison-projected-conversation',
      block_id: 'block-projected-conversation',
      sample_id: 'sample-projected-conversation',
      execution_attempt_id: 'attempt-projected-conversation',
    };
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    mkdirSync(join(runDir, 'coding-agent-workdir', 'node_modules', '.bin'), {
      recursive: true,
    });
    mkdirSync(join(runDir, 'home'), { recursive: true });
    const dependencyLink = join(
      runDir,
      'coding-agent-workdir',
      'node_modules',
      '.bin',
      'fixture-tool',
    );
    const homeLink = join(runDir, 'home', 'unrelated-cache');
    symlinkSync('/missing-dependency', dependencyLink);
    symlinkSync('/missing-home', homeLink);
    const verdict = JSON.parse(
      readFileSync(join(fixture.runDir, 'verdict.json'), 'utf8'),
    ) as Record<string, unknown>;
    verdict['campaign'] = campaign;
    writeFileSync(join(runDir, 'verdict.json'), `${JSON.stringify(verdict)}\n`);
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(join(evidence, 'checks.json'), '[]');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({
        files: ['conversation.json', 'checks.json', 'output/answer.txt'],
      }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    writeAttemptManifest(runDir, campaign);

    const direct = prepareRetainedInput(
      runDir,
      allocateGrade(fixture.gradesRoot, runDir),
    );
    const stagedRoot = join(fixture.root, 'projected-conversation-stage');
    const projection = stageRetainedSourceProjection(runDir, stagedRoot);
    const stagedGrades = join(fixture.root, 'projected-conversation-grades');
    mkdirSync(stagedGrades, { recursive: true });
    const staged = prepareRetainedInput(
      stagedRoot,
      allocateGrade(stagedGrades, stagedRoot),
      projection.context,
    );

    expect({ ...staged, root: direct.root }).toEqual(direct);
    expect(staged.files).toEqual(direct.files);
    expect(staged.sha256).toBe(direct.sha256);
    expect(staged.files.map((file) => file.path)).toContain(
      'availability.json',
    );
    expect(existsSync(join(stagedRoot, 'coding-agent-workdir'))).toBe(false);
    expect(existsSync(join(stagedRoot, 'home'))).toBe(false);
    expect(readlinkSync(dependencyLink)).toBe('/missing-dependency');
    expect(readlinkSync(homeLink)).toBe('/missing-home');
  } finally {
    fixture.cleanup();
  }
});

test('active legacy sources and external Git links are refused without importing evidence', () => {
  const fixture = createGradingFixture();
  try {
    const active = join(fixture.root, 'active');
    mkdirSync(active, { recursive: true });
    writeFileSync(join(active, 'checks.sh'), 'touch should-not-run\n');
    const activeAllocation = allocateGrade(fixture.gradesRoot, active);
    expect(() => prepareRetainedInput(active, activeAllocation)).toThrow(
      /terminal|finished|retained|verdict/i,
    );
    expect(existsSync(join(active, 'should-not-run'))).toBe(false);

    const external = join(fixture.root, 'external-git');
    mkdirSync(join(external, 'coding-agent-workdir'), { recursive: true });
    writeFileSync(
      join(external, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    writeFileSync(
      join(external, 'coding-agent-workdir', '.git'),
      'gitdir: /outside/live/worktree\n',
    );
    const gitAllocation = allocateGrade(fixture.gradesRoot, external);
    expect(() => prepareRetainedInput(external, gitAllocation)).toThrow(
      /Git|gitdir|external/i,
    );
  } finally {
    fixture.cleanup();
  }
});

test('authenticated export inventory mismatch is rejected rather than downgraded', () => {
  const fixture = createGradingFixture();
  try {
    const bundle = join(fixture.root, 'bundle');
    const runId = 'exported-run';
    const run = join(bundle, 'runs', runId);
    mkdirSync(join(run, 'coding-agent-workdir'), { recursive: true });
    writeFileSync(
      join(run, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    writeFileSync(
      join(run, 'coding-agent-workdir', 'review.txt'),
      'changed bytes',
    );
    const payload = {
      'verdict.json': createHash('sha256')
        .update(readFileSync(join(run, 'verdict.json')))
        .digest('hex'),
      'coding-agent-workdir/review.txt': '0'.repeat(64),
    };
    mkdirSync(bundle, { recursive: true });
    writeFileSync(
      join(bundle, 'manifest.json'),
      JSON.stringify({
        schema_version: 1,
        created_at: '2026-09-14T00:00:00.000Z',
        source_host: 'fixture',
        source_results_dir: '/results',
        entries: [
          {
            run_id: runId,
            source_path: '/results/run',
            scenario: 'fixture-scenario',
            coding_agent: 'fixture-agent',
            credential: 'fixture',
            os: 'linux',
            started_at: '2026-09-14T00:00:00.000Z',
            finished_at: '2026-09-14T00:00:00.000Z',
            final: 'pass',
            harness_rev: null,
            rev_recovery: 'unknown',
            superpowers_sha: null,
            superpowers_tree_sha: null,
            inferred_superpowers_sha: null,
            files: payload,
          },
        ],
        skipped: [],
      }),
    );
    const allocation = allocateGrade(fixture.gradesRoot, run);
    expect(() => prepareRetainedInput(run, allocation)).toThrow(
      /checksum|digest|mismatch|authenticated/i,
    );
  } finally {
    fixture.cleanup();
  }
});

test('authenticated attempt manifests bind campaign identity and hashes before import', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'attempt-run');
    const campaign = {
      campaign_id: 'campaign-1',
      comparison_id: 'comparison-1',
      block_id: 'block-1',
      sample_id: 'sample-1',
      execution_attempt_id: 'attempt-1',
    };
    mkdirSync(join(runDir, 'coding-agent-workdir'), { recursive: true });
    const verdict = JSON.parse(
      readFileSync(join(fixture.runDir, 'verdict.json'), 'utf8'),
    ) as Record<string, unknown>;
    verdict['campaign'] = campaign;
    writeFileSync(join(runDir, 'verdict.json'), `${JSON.stringify(verdict)}\n`);
    writeFileSync(
      join(runDir, 'coding-agent-workdir', 'review.txt'),
      'Known defect identified\n',
    );
    writeAttemptManifest(runDir, campaign);

    const allocation = allocateGrade(fixture.gradesRoot, runDir);
    const input = prepareRetainedInput(runDir, allocation);

    expect(input.provenance['authentication']).toBe('attempt-manifest');
    expect(input.provenance['campaign']).toEqual(campaign);
    expect(input.files.map((file) => file.path)).toContain('output/review.txt');
  } finally {
    fixture.cleanup();
  }
});

test('retained source projection preserves admitted legacy evidence while omitting unrelated links', () => {
  const fixture = createGradingFixture();
  try {
    const campaign = {
      campaign_id: 'campaign-projection',
      comparison_id: 'comparison-projection',
      block_id: 'block-projection',
      sample_id: 'sample-projection',
      execution_attempt_id: 'attempt-projection',
    };
    const verdictPath = join(fixture.runDir, 'verdict.json');
    const verdict = JSON.parse(readFileSync(verdictPath, 'utf8')) as Record<
      string,
      unknown
    >;
    verdict['campaign'] = campaign;
    writeFileSync(verdictPath, `${JSON.stringify(verdict)}\n`);

    const dependencyLink = join(
      fixture.runDir,
      'coding-agent-workdir',
      'node_modules',
      '.bin',
      'fixture-tool',
    );
    mkdirSync(join(dependencyLink, '..'), { recursive: true });
    symlinkSync('../../missing-fixture-tool', dependencyLink);
    const homeLink = join(fixture.runDir, 'home', 'unrelated-cache');
    mkdirSync(join(fixture.runDir, 'home', '.codex', 'sessions'), {
      recursive: true,
    });
    writeFileSync(
      join(fixture.runDir, 'home', '.codex', 'sessions', 'rollout.jsonl'),
      '{"type":"session_meta"}\n',
    );
    symlinkSync('/missing-unrelated-home', homeLink);
    writeAttemptManifest(fixture.runDir, campaign);

    const directRoot = join(fixture.root, 'direct-projection-grades');
    const stagedRoot = join(fixture.root, 'staged-source');
    const stagedGrades = join(fixture.root, 'staged-projection-grades');
    const unboundGrades = join(fixture.root, 'unbound-projection-grades');
    for (const root of [directRoot, stagedGrades, unboundGrades]) {
      mkdirSync(root, { recursive: true });
    }
    const direct = prepareRetainedInput(
      fixture.runDir,
      allocateGrade(directRoot, fixture.runDir),
    );
    const projection = stageRetainedSourceProjection(
      fixture.runDir,
      stagedRoot,
    );
    const staged = prepareRetainedInput(
      stagedRoot,
      allocateGrade(stagedGrades, stagedRoot),
      projection.context,
    );

    expect({ ...staged, root: direct.root }).toEqual(direct);
    expect(staged.files).toEqual(direct.files);
    expect(staged.sha256).toBe(direct.sha256);
    expect(staged.files.map((file) => file.path)).toContain(
      'raw-sessions/codex/rollout.jsonl',
    );
    expect(
      existsSync(join(stagedRoot, 'coding-agent-workdir', 'node_modules')),
    ).toBe(false);
    expect(existsSync(join(stagedRoot, 'home', 'unrelated-cache'))).toBe(false);
    expect(readlinkSync(dependencyLink)).toBe('../../missing-fixture-tool');
    expect(readlinkSync(homeLink)).toBe('/missing-unrelated-home');

    const unbound = prepareRetainedInput(
      stagedRoot,
      allocateGrade(unboundGrades, stagedRoot),
    );
    expect(unbound.provenance['authenticated']).toBe(false);
    expect(staged.provenance['authenticated']).toBe(true);

    const selectedPath = join(stagedRoot, 'coding-agent-workdir', 'review.txt');
    const selectedBytes = readFileSync(selectedPath);
    writeFileSync(selectedPath, 'tampered selected bytes\n');
    expect(() =>
      prepareRetainedInput(
        stagedRoot,
        allocateGrade(stagedGrades, stagedRoot),
        projection.context,
      ),
    ).toThrow(/projection|inventory|checksum|mismatch/i);
    writeFileSync(selectedPath, selectedBytes);

    const contextPath = join(stagedRoot, RETAINED_SOURCE_CONTEXT_PATH);
    writeFileSync(contextPath, `${readFileSync(contextPath, 'utf8')} `);
    expect(() =>
      prepareRetainedInput(
        stagedRoot,
        allocateGrade(stagedGrades, stagedRoot),
        projection.context,
      ),
    ).toThrow(/context|hash|checksum|mismatch/i);
  } finally {
    fixture.cleanup();
  }
});

test('retained source projection refuses a symlink in selected legacy evidence', () => {
  const fixture = createGradingFixture();
  try {
    symlinkSync(
      join(fixture.runDir, 'coding-agent-workdir', 'review.txt'),
      join(fixture.runDir, 'coding-agent-workdir', 'selected-link.txt'),
    );
    expect(() =>
      stageRetainedSourceProjection(
        fixture.runDir,
        join(fixture.root, 'selected-link-stage'),
      ),
    ).toThrow(/symlink|regular/i);
  } finally {
    fixture.cleanup();
  }
});

test('real exported legacy payloads use the BundleManifest format and retain only admitted evidence', () => {
  const fixture = createGradingFixture();
  try {
    const results = join(fixture.root, 'results');
    const runId = 'fixture-exported-run';
    const source = join(results, 'fixture-label', runId);
    mkdirSync(join(source, 'coding-agent-workdir'), { recursive: true });
    const verdict = JSON.parse(
      readFileSync(join(fixture.runDir, 'verdict.json'), 'utf8'),
    ) as Record<string, unknown>;
    verdict['checks'] = [
      {
        check: 'command-succeeds',
        args: ['bun', 'test'],
        negated: false,
        passed: true,
        detail: 'exit code 0',
        phase: 'post',
      },
    ];
    writeFileSync(join(source, 'verdict.json'), `${JSON.stringify(verdict)}\n`);
    writeFileSync(
      join(source, 'coding-agent-workdir', 'review.txt'),
      'Known defect identified\n',
    );
    mkdirSync(join(source, 'home', '.codex', 'sessions', '2026'), {
      recursive: true,
    });
    writeFileSync(
      join(source, 'home', '.codex', 'sessions', '2026', 'rollout.jsonl'),
      '{"type":"session_meta"}\n',
    );
    const bundle = join(fixture.root, 'exported-bundle');
    exportRuns({
      resultsDir: results,
      outDir: bundle,
      superpowersRepo: join(fixture.root, 'no-superpowers'),
      runner: new SpawnCommandRunner(),
      sourceHost: 'fixture-host',
      now: '2026-09-14T00:00:00.000Z',
    });

    const payload = join(bundle, 'runs', runId);
    const payloadBefore = inventoryFiles(payload);
    const allocation = allocateGrade(fixture.gradesRoot, payload);
    const input = prepareRetainedInput(payload, allocation);
    const stagedSource = join(fixture.root, 'exported-stage');
    const projection = stageRetainedSourceProjection(payload, stagedSource);
    const stagedGrades = join(fixture.root, 'exported-stage-grades');
    mkdirSync(stagedGrades, { recursive: true });
    const stagedInput = prepareRetainedInput(
      stagedSource,
      allocateGrade(stagedGrades, stagedSource),
      projection.context,
    );
    expect(input.source.mode).toBe('legacy');
    expect(input.provenance['authentication']).toBe('export-manifest');
    expect(input.files.map((file) => file.path)).toContain(
      'raw-sessions/2026/rollout.jsonl',
    );
    expect(input.files.map((file) => file.path)).toContain('output/review.txt');
    expect(input.files.map((file) => file.path)).toContain('checks.json');
    expect(
      JSON.parse(readFileSync(join(input.root, 'checks.json'), 'utf8')),
    ).toEqual(verdict['checks']);
    expect(input.files.map((file) => file.path)).not.toContain('verdict.json');
    expect(
      input.files.some((file) => file.path.startsWith('gauntlet-agent/')),
    ).toBe(false);
    expect({ ...stagedInput, root: input.root }).toEqual(input);
    expect(stagedInput.files).toEqual(input.files);
    expect(stagedInput.sha256).toBe(input.sha256);
    expect(stagedInput.provenance).toEqual(input.provenance);
    assertInventory(payload, payloadBefore);

    const manifestPath = join(bundle, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    if (manifest.entries[0] !== undefined) {
      manifest.entries[0]['scenario'] = 'inconsistent-scenario';
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
    expect(() =>
      prepareRetainedInput(payload, allocateGrade(fixture.gradesRoot, payload)),
    ).toThrow(/identity mismatch/i);
    expect(() =>
      stageRetainedSourceProjection(
        payload,
        join(fixture.root, 'inconsistent-export-stage'),
      ),
    ).toThrow(/identity mismatch/i);
  } finally {
    fixture.cleanup();
  }
});

test('conversation imports authenticate indexed evidence and reject post-manifest changes', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'conversation-attempt');
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    const verdict = JSON.parse(
      readFileSync(join(fixture.runDir, 'verdict.json'), 'utf8'),
    ) as Record<string, unknown>;
    const campaign = {
      campaign_id: 'campaign-conversation',
      comparison_id: 'comparison-conversation',
      block_id: 'block-conversation',
      sample_id: 'sample-conversation',
      execution_attempt_id: 'attempt-conversation',
    };
    verdict['campaign'] = campaign;
    writeFileSync(join(runDir, 'verdict.json'), `${JSON.stringify(verdict)}\n`);
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(join(evidence, 'checks.json'), '[]');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({
        files: ['conversation.json', 'checks.json', 'output/answer.txt'],
      }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    writeAttemptManifest(runDir, campaign);

    const firstAllocation = allocateGrade(fixture.gradesRoot, runDir);
    const firstInput = prepareRetainedInput(runDir, firstAllocation);
    expect(firstInput.provenance['authentication']).toBe('attempt-manifest');
    expect(firstInput.provenance['campaign']).toEqual(campaign);

    writeFileSync(join(evidence, 'output', 'answer.txt'), 'tampered\n');

    const allocation = allocateGrade(fixture.gradesRoot, runDir);
    expect(() => prepareRetainedInput(runDir, allocation)).toThrow(
      /authenticated manifest|checksum|mismatch/i,
    );
  } finally {
    fixture.cleanup();
  }
});

test('conversation imports reject malformed authentication instead of bypassing it', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'conversation-malformed-auth');
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    writeFileSync(
      join(runDir, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({ files: ['conversation.json', 'output/answer.txt'] }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    writeFileSync(join(runDir, 'manifest.json'), '{ malformed auth\n');

    const allocation = allocateGrade(fixture.gradesRoot, runDir);
    expect(() => prepareRetainedInput(runDir, allocation)).toThrow(
      /authenticated manifest|JSON|invalid/i,
    );
  } finally {
    fixture.cleanup();
  }
});

test('active indexed conversation sources are refused without source mutation', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'active-conversation');
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'still active',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(join(evidence, 'checks.json'), '[]');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({
        files: ['conversation.json', 'checks.json', 'output/answer.txt'],
      }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );
    const before = inventoryFiles(evidence);
    const allocation = allocateGrade(fixture.gradesRoot, runDir);

    expect(() => prepareRetainedInput(runDir, allocation)).toThrow(
      /terminal|finished|verdict|sealed/i,
    );
    expect(inventoryFiles(evidence)).toEqual(before);
  } finally {
    fixture.cleanup();
  }
});

test('legacy direct session imports reject ancestor symlinks', () => {
  const fixture = createGradingFixture();
  try {
    const homeOutside = join(fixture.root, 'outside-home');
    mkdirSync(join(homeOutside, '.codex', 'sessions'), { recursive: true });
    writeFileSync(
      join(homeOutside, '.codex', 'sessions', 'rollout.jsonl'),
      '{"outside":true}\n',
    );
    const homeLinkRun = join(fixture.root, 'home-link-run');
    mkdirSync(join(homeLinkRun, 'coding-agent-workdir'), { recursive: true });
    writeFileSync(
      join(homeLinkRun, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    symlinkSync(homeOutside, join(homeLinkRun, 'home'), 'dir');
    const homeLinkAllocation = allocateGrade(fixture.gradesRoot, homeLinkRun);
    expect(() => prepareRetainedInput(homeLinkRun, homeLinkAllocation)).toThrow(
      /symlink|real directory|retained evidence/i,
    );

    const codexOutside = join(fixture.root, 'outside-codex');
    mkdirSync(join(codexOutside, 'sessions'), { recursive: true });
    writeFileSync(
      join(codexOutside, 'sessions', 'rollout.jsonl'),
      '{"outside":true}\n',
    );
    const codexLinkRun = join(fixture.root, 'codex-link-run');
    mkdirSync(join(codexLinkRun, 'home'), { recursive: true });
    writeFileSync(
      join(codexLinkRun, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    symlinkSync(codexOutside, join(codexLinkRun, 'home', '.codex'), 'dir');
    const codexLinkAllocation = allocateGrade(fixture.gradesRoot, codexLinkRun);
    expect(() =>
      prepareRetainedInput(codexLinkRun, codexLinkAllocation),
    ).toThrow(/symlink|real directory|retained evidence/i);
  } finally {
    fixture.cleanup();
  }
});

test('legacy raw-session reads stay pinned when an ancestor is replaced at open time', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'racing-legacy-run');
    const sessions = join(runDir, 'home', '.codex', 'sessions');
    const outside = join(fixture.root, 'racing-outside');
    mkdirSync(sessions, { recursive: true });
    mkdirSync(join(outside, '.codex', 'sessions'), { recursive: true });
    writeFileSync(join(sessions, 'rollout.jsonl'), '{"source":"original"}\n');
    writeFileSync(
      join(outside, '.codex', 'sessions', 'rollout.jsonl'),
      '{"source":"attacker"}\n',
    );
    writeFileSync(
      join(runDir, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );

    const realOpen = fs.openSync;
    let swapped = false;
    const spy = spyOn(fs, 'openSync').mockImplementation(((
      path: fs.PathLike,
      flags?: fs.OpenMode,
      mode?: fs.Mode | null,
    ) => {
      if (!swapped && String(path).endsWith('/rollout.jsonl')) {
        swapped = true;
        renameSync(join(runDir, 'home'), join(runDir, 'home-original'));
        symlinkSync(outside, join(runDir, 'home'), 'dir');
      }
      return realOpen(path, flags as fs.OpenMode, mode);
    }) as typeof fs.openSync);
    try {
      const allocation = allocateGrade(fixture.gradesRoot, runDir);
      const input = prepareRetainedInput(runDir, allocation);
      expect(swapped).toBe(true);
      expect(
        readFileSync(
          join(input.root, 'raw-sessions', 'codex', 'rollout.jsonl'),
          'utf8',
        ),
      ).toContain('original');
      expect(
        readFileSync(
          join(input.root, 'raw-sessions', 'codex', 'rollout.jsonl'),
          'utf8',
        ),
      ).not.toContain('attacker');
    } finally {
      spy.mockRestore();
      unlinkSync(join(runDir, 'home'));
      renameSync(join(runDir, 'home-original'), join(runDir, 'home'));
    }
  } finally {
    fixture.cleanup();
  }
});

test('unauthenticated conversation copies and metadata share one admitted inventory', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'unauthenticated-conversation');
    const evidence = join(runDir, 'evidence');
    mkdirSync(join(evidence, 'output'), { recursive: true });
    mkdirSync(join(runDir, 'conversation-input'), { recursive: true });
    writeFileSync(
      join(runDir, 'verdict.json'),
      readFileSync(join(fixture.runDir, 'verdict.json')),
    );
    writeFileSync(
      join(evidence, 'conversation.json'),
      JSON.stringify({
        status: 'completed',
        endpoint: 'delivery',
        reason: 'done',
        timestamp: '2026-09-14T00:00:00.000Z',
        evidence: { path: 'output/answer.txt', quote: 'done' },
      }),
    );
    writeFileSync(join(evidence, 'output', 'answer.txt'), 'done\n');
    writeFileSync(join(evidence, 'checks.json'), '[]');
    writeFileSync(
      join(evidence, 'index.json'),
      JSON.stringify({
        files: ['conversation.json', 'checks.json', 'output/answer.txt'],
      }),
    );
    writeFileSync(
      join(runDir, 'conversation-input', 'rubric.md'),
      readFileSync(fixture.rubricPath),
    );

    const originalChecks = readFileSync(join(evidence, 'checks.json'));
    const realOpen = fs.openSync;
    let checksOpens = 0;
    let replaced = false;
    const spy = spyOn(fs, 'openSync').mockImplementation(((
      path: fs.PathLike,
      flags?: fs.OpenMode,
      mode?: fs.Mode | null,
    ) => {
      if (String(path).endsWith('/checks.json')) {
        checksOpens += 1;
        // inventoryFiles reads checks first, admitted metadata reads it
        // second, and the snapshot copy reads it third. Replace it at that
        // boundary.
        if (checksOpens === 3) {
          replaced = true;
          writeFileSync(join(evidence, 'checks.json'), '[1]\n');
        }
      }
      return realOpen(path, flags as fs.OpenMode, mode);
    }) as typeof fs.openSync);
    try {
      const allocation = allocateGrade(fixture.gradesRoot, runDir);
      expect(() => prepareRetainedInput(runDir, allocation)).toThrow(
        /admitted|authenticated|checksum|inventory|mismatch/i,
      );
      expect(replaced).toBe(true);
    } finally {
      spy.mockRestore();
      writeFileSync(join(evidence, 'checks.json'), originalChecks);
    }
  } finally {
    fixture.cleanup();
  }
});

test('authenticated attempts admit and bind intentionally uncovered home sessions', () => {
  const fixture = createGradingFixture();
  try {
    const runDir = join(fixture.root, 'attempt-with-home-session');
    const homeSessions = join(runDir, 'home', '.codex', 'sessions');
    const campaign = {
      campaign_id: 'campaign-home-session',
      comparison_id: 'comparison-home-session',
      block_id: 'block-home-session',
      sample_id: 'sample-home-session',
      execution_attempt_id: 'attempt-home-session',
    };
    mkdirSync(homeSessions, { recursive: true });
    mkdirSync(join(runDir, 'coding-agent-workdir'), { recursive: true });
    const verdict = JSON.parse(
      readFileSync(join(fixture.runDir, 'verdict.json'), 'utf8'),
    ) as Record<string, unknown>;
    verdict['campaign'] = campaign;
    writeFileSync(join(runDir, 'verdict.json'), `${JSON.stringify(verdict)}\n`);
    writeFileSync(
      join(runDir, 'coding-agent-workdir', 'review.txt'),
      'Known defect identified\n',
    );
    writeFileSync(
      join(homeSessions, 'rollout.jsonl'),
      '{"type":"session_meta"}\n',
    );
    writeAttemptManifest(runDir, campaign);

    const allocation = allocateGrade(fixture.gradesRoot, runDir);
    const input = prepareRetainedInput(runDir, allocation);
    expect(input.provenance['authentication']).toBe('attempt-manifest');
    expect(input.provenance['manifest_coverage']).toBe(
      'attempt-manifest-plus-curated-home-sessions',
    );
    expect(input.provenance['uncovered_home_session_files']).toEqual([
      'home/.codex/sessions/rollout.jsonl',
    ]);
    expect(input.limitations).toContain(
      'attempt manifest intentionally excludes throwaway home; allowlisted raw sessions were admitted and hash-bound at import',
    );
    expect(input.files.map((file) => file.path)).toContain(
      'raw-sessions/codex/rollout.jsonl',
    );
    expect(
      readFileSync(
        join(input.root, 'raw-sessions', 'codex', 'rollout.jsonl'),
        'utf8',
      ),
    ).toContain('session_meta');
    expect(JSON.stringify(input.provenance)).toContain('attempt-manifest');
  } finally {
    fixture.cleanup();
  }
});

test('copyRegularFiles checks copied bytes against an authenticated inventory', () => {
  const fixture = createGradingFixture();
  try {
    const source = join(fixture.root, 'copy-source');
    const destination = join(fixture.root, 'copy-destination');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'answer.txt'), 'original\n');
    const expected = inventoryFiles(source);
    writeFileSync(join(source, 'answer.txt'), 'replacement\n');

    expect(() =>
      copyRegularFiles(source, destination, ['answer.txt'], expected),
    ).toThrow(/authenticated|checksum|size|mismatch/i);
    expect(existsSync(join(destination, 'answer.txt'))).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

test('retained input rejects fabricated allocations inside the source before reading or writing', () => {
  const fixture = createGradingFixture();
  try {
    const before = inventoryFiles(fixture.runDir);
    const mode = statSync(fixture.runDir).mode;
    const fabricated = {
      gradeId: 'fabricated-grade',
      gradeDir: join(fixture.runDir, 'fabricated-grade'),
      sourcePath: fixture.runDir,
    };

    expect(() => prepareRetainedInput(fixture.runDir, fabricated)).toThrow(
      /overlap|source|grade/i,
    );
    expect(inventoryFiles(fixture.runDir)).toEqual(before);
    expect(statSync(fixture.runDir).mode).toBe(mode);
  } finally {
    fixture.cleanup();
  }
});
