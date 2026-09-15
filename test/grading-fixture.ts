import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from '../src/remove-tree.ts';

export type GradingFixture = {
  root: string;
  runDir: string;
  gradesRoot: string;
  rubricPath: string;
  recipePath: string;
  checkerPath: string;
  cleanup(): void;
};

export function createGradingFixture(): GradingFixture {
  const root = mkdtempSync(join(tmpdir(), 'grading-'));
  const runDir = join(root, 'legacy-run');
  const gradesRoot = join(root, 'grades');
  const rubricPath = join(root, 'rubric.md');
  const recipePath = join(root, 'recipe.yaml');
  const checkerPath = join(root, 'checkers', 'checker.mjs');
  mkdirSync(join(runDir, 'coding-agent-workdir'), { recursive: true });
  mkdirSync(join(runDir, 'gauntlet-agent'), { recursive: true });
  mkdirSync(gradesRoot, { recursive: true });
  mkdirSync(join(root, 'checkers'), { recursive: true });

  const timestamp = '2026-09-14T00:00:00.000Z';
  writeFileSync(
    join(runDir, 'verdict.json'),
    `${JSON.stringify(
      {
        schema: 1,
        final: 'pass',
        final_reason: 'fixture terminal run',
        gauntlet: null,
        checks: [],
        error: null,
        economics: null,
        scenario: 'fixture-scenario',
        coding_agent: 'fixture-agent',
        started_at: timestamp,
        finished_at: timestamp,
        credential: 'fixture',
        os: 'linux',
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(runDir, 'coding-agent-workdir', 'review.txt'),
    'Known defect identified\n',
  );
  writeFileSync(
    rubricPath,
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
      '',
    ].join('\n'),
  );
  writeFileSync(
    recipePath,
    [
      'schema_version: 1',
      'name: fixture-grader',
      'rubric: ./rubric.md',
      'checks:',
      '  - id: check-001',
      '    checker: ./checkers/checker.mjs',
      '    criteria: [criterion-001, criterion-002]',
      '    timeout_seconds: 30',
      '    config: {}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    checkerPath,
    [
      '#!/usr/bin/env bun',
      'const inputPath = process.env.QUORUM_CHECK_INPUT;',
      'if (!inputPath) process.exit(2);',
      'const input = JSON.parse(await Bun.file(inputPath).text());',
      'const evidence = { kind: "input", path: "coding-agent-workdir/review.txt" };',
      'const criteria = input.criteria.map((criterion) => ({',
      '  criterion_id: criterion.criterion_id,',
      '  verdict: "pass",',
      '  observation: "Fixture observation",',
      '  basis: "Fixture basis",',
      '  limitations: "",',
      '  evidence: [evidence],',
      '}));',
      'process.stdout.write(JSON.stringify({ schema_version: 1, invocation_id: input.invocation_id, check_id: input.check_id, criteria }));',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(checkerPath, 0o755);

  return {
    root,
    runDir,
    gradesRoot,
    rubricPath,
    recipePath,
    checkerPath,
    cleanup: () => removeTree(root),
  };
}
