// Cross-boundary retained grading qualification. The Gauntlet process is the
// real CLI from GAUNTLET_ROOT; only its provider transport is scripted locally.
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { EvidenceFile, GradeRecord } from '../src/contracts/grading.ts';
import { envSnapshot, getEnv } from '../src/env.ts';
import type { BundleEntry } from '../src/export-runs/manifest.ts';
import { assertInventory, inventoryFiles } from '../src/grading/files.ts';
import { parseRubric } from '../src/grading/recipe.ts';
import { DeferredResponses } from './assessment-wire-fixture.ts';

const gauntletRoot = getEnv('GAUNTLET_ROOT');
const CLI = resolve(import.meta.dir, '..', 'src', 'cli', 'index.ts');

const criterionTexts = [
  'The retained review identifies the known defect and records the source.',
  'The retained review preserves a citation for the inspected output in structured evidence.',
] as const;

const rubricText = [
  '---',
  'id: retained-matrix',
  'title: Retained grading matrix',
  'status: ready',
  'tags: fixture, retained, matrix',
  '---',
  '',
  'Inspect the retained review output and keep this shared rubric context in every generated subset.',
  '',
  '## Acceptance Criteria',
  '- The retained review identifies the known defect',
  '  and records the source.',
  '- The retained review preserves a citation for the inspected output',
  '  in structured evidence.',
  '',
].join('\n');

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

function writeText(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, mode === undefined ? undefined : { mode });
}

function terminalVerdict(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify(
    {
      schema: 1,
      final: 'pass',
      final_reason: 'retained matrix fixture',
      gauntlet: null,
      checks: [
        {
          check: 'fixture-retained',
          args: [],
          negated: false,
          passed: true,
          detail: 'historical check is retained as input metadata',
          phase: 'post',
        },
      ],
      error: null,
      economics: null,
      scenario: 'retained-matrix',
      coding_agent: 'fixture-agent',
      started_at: '2026-09-14T00:00:00.000Z',
      finished_at: '2026-09-14T00:00:30.000Z',
      credential: 'offline',
      os: 'linux',
      ...overrides,
    },
    null,
    2,
  )}\n`;
}

function writeSentinels(runDir: string, launchEvents: string): void {
  writeText(
    join(runDir, 'setup.sh'),
    `#!/bin/sh\nprintf 'setup\\n' >> ${shellQuote(launchEvents)}\nprintf 'setup sentinel invoked\\n' >&2\nexit 97\n`,
    0o755,
  );
  writeText(
    join(runDir, 'checks.sh'),
    `#!/bin/sh\nprintf 'checks\\n' >> ${shellQuote(launchEvents)}\nprintf 'checks sentinel invoked\\n' >&2\nexit 97\n`,
    0o755,
  );
  writeText(
    join(runDir, 'coding-agent-launcher.sh'),
    `#!/bin/sh\nprintf 'subject\\n' >> ${shellQuote(launchEvents)}\nprintf 'Coding-Agent sentinel invoked\\n' >&2\nexit 97\n`,
    0o755,
  );
}

function writeLegacySource(
  runDir: string,
  launchEvents: string,
  extra: (runDir: string) => void = () => {},
): void {
  mkdirSync(runDir, { recursive: true });
  writeText(join(runDir, 'verdict.json'), terminalVerdict());
  writeText(
    join(runDir, 'coding-agent-workdir', 'review.txt'),
    'Known defect identified\nSource: output/review.txt\n',
  );
  writeSentinels(runDir, launchEvents);
  extra(runDir);
}

function writeConversationSource(runDir: string, launchEvents: string): void {
  const conversation = {
    status: 'completed',
    endpoint: 'delivery',
    reason: 'fixture delivery retained',
    timestamp: '2026-09-14T00:00:30.000Z',
    evidence: {
      path: 'output/review.txt',
      quote: 'Known defect identified',
    },
  };
  writeText(join(runDir, 'verdict.json'), terminalVerdict({ conversation }));
  writeText(join(runDir, 'conversation-input', 'rubric.md'), rubricText);
  writeText(
    join(runDir, 'evidence', 'conversation.json'),
    `${JSON.stringify(conversation)}\n`,
  );
  writeText(
    join(runDir, 'evidence', 'checks.json'),
    `${JSON.stringify([
      {
        check: 'fixture-retained',
        args: [],
        negated: false,
        passed: true,
        detail: 'historical check is retained as input metadata',
        phase: 'post',
      },
    ])}\n`,
  );
  writeText(join(runDir, 'evidence', 'trajectory.json'), '{"steps":[]}\n');
  writeText(
    join(runDir, 'evidence', 'output', 'review.txt'),
    'Known defect identified\nSource: output/review.txt\n',
  );
  writeText(
    join(runDir, 'evidence', 'index.json'),
    `${JSON.stringify({
      files: [
        'conversation.json',
        'checks.json',
        'output/review.txt',
        'trajectory.json',
      ],
    })}\n`,
  );
  writeSentinels(runDir, launchEvents);
}

function writeExportManifest(
  bundleRoot: string,
  payload: string,
  runId: string,
): void {
  const files = Object.fromEntries(
    inventoryFiles(payload).map((file) => [file.path, file.sha256]),
  );
  const entry: BundleEntry = {
    run_id: runId,
    source_path: `/retained-export-source/${runId}`,
    scenario: 'retained-matrix',
    coding_agent: 'fixture-agent',
    credential: 'offline',
    os: 'linux',
    started_at: '2026-09-14T00:00:00.000Z',
    finished_at: '2026-09-14T00:00:30.000Z',
    final: 'pass',
    harness_rev: null,
    rev_recovery: 'unknown',
    superpowers_sha: null,
    superpowers_tree_sha: null,
    inferred_superpowers_sha: null,
    files,
  };
  writeText(
    join(bundleRoot, 'manifest.json'),
    `${JSON.stringify(
      {
        schema_version: 1,
        created_at: '2026-09-14T00:01:00.000Z',
        source_host: 'retained-matrix-fixture',
        source_results_dir: '/retained-matrix-fixture/results',
        entries: [entry],
        skipped: [],
      },
      null,
      2,
    )}\n`,
  );
}

type Source = {
  label: 'conversation' | 'direct' | 'exported';
  path: string;
  originalFiles: EvidenceFile[];
};

function createSources(root: string, launchEvents: string): Source[] {
  const conversation = join(root, 'conversation-retained');
  mkdirSync(conversation, { recursive: true });
  writeConversationSource(conversation, launchEvents);

  const direct = join(root, 'direct-legacy');
  writeLegacySource(direct, launchEvents);

  const bundleRoot = join(root, 'export-bundle');
  const exported = join(bundleRoot, 'runs', 'exported-legacy');
  writeLegacySource(exported, launchEvents, (runDir) => {
    writeText(join(runDir, 'trajectory.json'), '{"steps":[]}\n');
    writeText(
      join(runDir, 'raw-sessions', 'fixture.jsonl'),
      '{"event":"retained"}\n',
    );
  });
  writeExportManifest(bundleRoot, exported, 'exported-legacy');

  return [
    {
      label: 'conversation',
      path: conversation,
      originalFiles: inventoryFiles(conversation),
    },
    { label: 'direct', path: direct, originalFiles: inventoryFiles(direct) },
    {
      label: 'exported',
      path: exported,
      originalFiles: inventoryFiles(exported),
    },
  ];
}

function writeCustomChecker(path: string, launchEvents: string): void {
  writeText(
    path,
    `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(launchEvents)}, 'custom\\n');
const inputPath = process.env.QUORUM_CHECK_INPUT;
if (!inputPath) process.exit(2);
const input = JSON.parse(await Bun.file(inputPath).text());
await Bun.write('custom-report.json', JSON.stringify({
  check_id: input.check_id,
  invocation_id: input.invocation_id,
  cited: 'output/review.txt',
}) + '\\n');
const evidence = [
  { kind: 'input', path: 'output/review.txt' },
  { kind: 'artifact', path: 'custom-report.json' },
];
process.stdout.write(JSON.stringify({
  schema_version: 1,
  invocation_id: input.invocation_id,
  check_id: input.check_id,
  criteria: input.criteria.map((criterion) => ({
    criterion_id: criterion.criterion_id,
    verdict: 'pass',
    observation: 'The custom checker observed the retained review.',
    basis: 'The custom checker read the protocol input and cited its output.',
    limitations: 'This scripted checker does not assess semantic grading accuracy.',
    evidence,
  })),
  metrics: { scripted: true },
}));
`,
    0o755,
  );
  chmodSync(path, 0o755);
}

type ProcessLaunchEvent = {
  method: 'spawn' | 'spawnSync';
  command: string;
  argv: string[];
  cwd: string | null;
};

/**
 * Install an observer in the actual `quorum grade` child.  The source and
 * checker sentinels below are useful negative guards, but only this preload
 * can observe the grading process's own child-process launch boundary.
 */
function writeProcessLaunchObserver(path: string, eventsPath: string): void {
  writeText(
    path,
    `${[
      "import { createRequire } from 'node:module';",
      "import { appendFileSync } from 'node:fs';",
      'const require = createRequire(import.meta.url);',
      "const childProcess = require('node:child_process');",
      `const eventsPath = ${JSON.stringify(eventsPath)};`,
      'const argvOf = (value) => Array.isArray(value) ? value.map(String) : [];',
      'const optionsOf = (value, options) => options ?? (value && !Array.isArray(value) ? value : undefined);',
      'const record = (method, command, value, options) => {',
      '  appendFileSync(eventsPath, JSON.stringify({ method, command: String(command), argv: argvOf(value), cwd: optionsOf(value, options)?.cwd ?? null }) + "\\n");',
      '};',
      'const originalSpawn = childProcess.spawn;',
      'const originalSpawnSync = childProcess.spawnSync;',
      'childProcess.spawn = function(command, value, options) { record("spawn", command, value, options); return originalSpawn.apply(this, arguments); };',
      'childProcess.spawnSync = function(command, value, options) { record("spawnSync", command, value, options); return originalSpawnSync.apply(this, arguments); };',
    ].join('\n')}\n`,
  );
}

function writeRecipe(path: string, checks: readonly string[]): void {
  writeText(
    path,
    [
      'schema_version: 1',
      `name: ${basename(path, '.yaml')}`,
      'rubric: ./rubric.md',
      'checks:',
      ...checks,
      '',
    ].join('\n'),
  );
}

function makeGauntletLauncher(root: string, launchEvents: string): string {
  if (gauntletRoot === undefined) throw new Error('GAUNTLET_ROOT is required');
  const launcher = join(root, 'gauntlet');
  writeText(
    launcher,
    `#!/bin/sh\nprintf 'gauntlet\\n' >> ${shellQuote(launchEvents)}\nexec ${shellQuote(process.execPath)} ${shellQuote(join(gauntletRoot, 'src/index.ts'))} "$@"\n`,
    0o755,
  );
  chmodSync(launcher, 0o755);
  return launcher;
}

function makeCliLauncher(
  root: string,
  launchEvents: string,
  processEvents: string,
): string {
  const launcher = join(root, 'quorum-grade');
  const observer = join(root, 'process-launch-observer.mjs');
  writeProcessLaunchObserver(observer, processEvents);
  writeText(
    launcher,
    `#!/bin/sh\nprintf 'cli\\n' >> ${shellQuote(launchEvents)}\nexec ${shellQuote(process.execPath)} --preload ${shellQuote(observer)} ${shellQuote(CLI)} "$@"\n`,
    0o755,
  );
  chmodSync(launcher, 0o755);
  return launcher;
}

type LoopbackRequest = {
  tools: { name: string }[];
  messages: { role: string; content: unknown }[];
  model: string;
};

function resultTexts(request: LoopbackRequest): string[] {
  return request.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content
          .filter(
            (block): block is { type: string; content?: string } =>
              typeof block === 'object' &&
              block !== null &&
              'type' in block &&
              block.type === 'tool_result',
          )
          .map((block) => block.content ?? '')
      : [],
  );
}

function loopbackResponse(
  request: LoopbackRequest,
  index: number,
  report: boolean,
  repair: boolean,
): Response {
  const body = JSON.stringify(request)
    .replaceAll('\\n', ' ')
    .replace(/\s+/g, ' ');
  const selected = criterionTexts.filter((text) => body.includes(text));
  if (selected.length === 0)
    throw new Error('loopback could not find the generated rubric criteria');
  const rows = selected.map((text) => ({
    verdict: 'pass',
    observation: `Observed retained evidence for: ${text}`,
    basis: 'The loopback assessor read the cited retained output.',
    limitations:
      'The transport fixture does not assess semantic grading accuracy.',
    references: ['output/review.txt'],
  }));
  const input = repair
    ? {
        summary: 'Repaired retained report',
        reasoning: `The retained review was read and the report was repaired.\n<criteria>${JSON.stringify(rows)}</criteria>`,
      }
    : {
        summary: report
          ? 'Inspected retained output'
          : 'Reading retained output',
        reasoning:
          'The loopback assessor inspected the retained review output.',
        ...(report ? { criteria: rows } : {}),
      };
  return Response.json({
    id: `retained-${index}`,
    type: 'message',
    role: 'assistant',
    model: request.model,
    content: [
      {
        type: 'tool_use',
        id: `tool-${index}`,
        name: report ? 'report_result' : 'read_evidence',
        input: report ? input : { path: 'output/review.txt' },
      },
    ],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
    },
  });
}

function readGrades(root: string): GradeRecord[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, 'grade.json'))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, 'utf8')) as GradeRecord);
}

function readLaunchEvents(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function readProcessLaunchEvents(path: string): ProcessLaunchEvent[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as ProcessLaunchEvent);
}

function compactWireText(text: string): string {
  return text.replaceAll('\\n', ' ').replace(/\s+/g, ' ');
}

async function runGradeCli(args: {
  sources: readonly string[];
  recipe: string;
  gradesRoot: string;
  credentials: string;
  gauntlet: string;
  cli: string;
  home: string;
}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const host = envSnapshot();
  const child = spawn(
    args.cli,
    [
      'grade',
      ...args.sources,
      '--grader',
      args.recipe,
      '--grades-root',
      args.gradesRoot,
      '--credentials-file',
      args.credentials,
      '--gauntlet-bin',
      args.gauntlet,
    ],
    {
      cwd: resolve(import.meta.dir, '..'),
      env: {
        ...host,
        HOME: args.home,
        GAUNTLET_ROOT: gauntletRoot ?? '',
        ANTHROPIC_API_KEY: 'loopback-only',
      },
    },
  );
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) =>
    stdout.push(String(chunk)),
  );
  child.stderr?.on('data', (chunk: Buffer | string) =>
    stderr.push(String(chunk)),
  );
  return new Promise((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (status) =>
      resolveResult({
        status,
        stdout: stdout.join(''),
        stderr: stderr.join(''),
      }),
    );
  });
}

test.skipIf(!gauntletRoot)(
  'grades conversation, direct legacy, and exported legacy sources with whole and split recipes',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'grading-gauntlet-matrix-'));
    const launchEvents = join(root, 'source-launch-events.log');
    const processEvents = join(root, 'process-launch-events.jsonl');
    writeFileSync(launchEvents, '');
    writeFileSync(processEvents, '');
    const sources = createSources(root, launchEvents);
    const rubricPath = join(root, 'rubric.md');
    writeText(rubricPath, rubricText);
    const customChecker = join(root, 'custom-checker.mjs');
    writeCustomChecker(customChecker, launchEvents);
    const wholeRecipe = join(root, 'whole.yaml');
    const splitRecipe = join(root, 'split.yaml');
    writeRecipe(wholeRecipe, [
      '  - id: gauntlet-whole',
      '    checker: gauntlet-assess',
      '    criteria: [criterion-001, criterion-002]',
      '    timeout_seconds: 30',
      '    credential: loopback',
      '    config: {}',
    ]);
    writeRecipe(splitRecipe, [
      '  - id: gauntlet-primary',
      '    checker: gauntlet-assess',
      '    criteria: [criterion-001]',
      '    timeout_seconds: 30',
      '    credential: loopback',
      '    config: {}',
      '  - id: executable-secondary',
      `    checker: ${customChecker}`,
      '    criteria: [criterion-002]',
      '    timeout_seconds: 30',
      '    config: {}',
    ]);
    const gradesRoot = join(root, 'grades');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const gauntlet = makeGauntletLauncher(root, launchEvents);
    const cli = makeCliLauncher(root, launchEvents, processEvents);
    let reportCount = 0;
    let repairCount = 0;
    let timeoutMode = false;
    const deferred = new DeferredResponses();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(httpRequest) {
        if (new URL(httpRequest.url).pathname !== '/v1/messages')
          return new Response('Unexpected path', { status: 400 });
        const request = (await httpRequest.json()) as LoopbackRequest;
        if (timeoutMode) {
          return deferred.response();
        }
        const hasToolResult = resultTexts(request).length > 0;
        const report = hasToolResult;
        const repair = report && reportCount === 0;
        if (report) {
          reportCount += 1;
          if (repair) repairCount += 1;
        }
        return loopbackResponse(request, reportCount, report, repair);
      },
    });
    const credentialsPath = join(root, 'credentials.yaml');
    writeText(
      credentialsPath,
      [
        'loopback:',
        '  model: claude-sonnet-4-6',
        '  api: anthropic',
        `  base_url: http://127.0.0.1:${server.port}`,
        '  auth: api-key',
        '  api_key_env: ANTHROPIC_API_KEY',
        '  harnesses: [claude]',
        '',
      ].join('\n'),
    );
    try {
      const first = await runGradeCli({
        sources: sources.map((source) => source.path),
        recipe: wholeRecipe,
        gradesRoot,
        credentials: credentialsPath,
        gauntlet,
        cli,
        home,
      });
      expect(first.status).toBe(0);
      const second = await runGradeCli({
        sources: sources.map((source) => source.path),
        recipe: splitRecipe,
        gradesRoot,
        credentials: credentialsPath,
        gauntlet,
        cli,
        home,
      });
      expect(second.status).toBe(0);

      const grades = readGrades(gradesRoot);
      expect(grades).toHaveLength(6);
      const expectedIds = [...parseRubric(rubricText).criteria].map(
        (criterion) => criterion.criterion_id,
      );
      for (const source of sources) {
        const matching = grades.filter(
          (grade) => grade.source_path === resolve(source.path),
        );
        expect(matching).toHaveLength(2);
        const [whole, split] = matching;
        expect(whole?.grade_id).toBeString();
        expect(split?.grade_id).toBeString();
        expect(whole?.grade_id).not.toBe(split?.grade_id);
        for (const grade of [whole, split]) {
          expect(grade?.status).toBe('completed');
          expect(grade?.summary).toBe('pass');
          expect(grade?.criteria.map((row) => row.criterion_id)).toEqual(
            expectedIds,
          );
          for (const row of grade?.criteria ?? []) {
            expect(row.verdict).toBe('pass');
            expect(row.observation).not.toBe('');
            expect(row.basis).not.toBe('');
            expect(row.limitations).not.toBe('');
            expect(row.evidence).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  kind: 'input',
                  path: 'output/review.txt',
                }),
              ]),
            );
          }
        }
        if (whole !== undefined && split !== undefined) {
          for (const grade of [whole, split]) {
            for (const check of grade.checks) {
              const runPath = join(
                gradesRoot,
                grade.grade_id,
                'checks',
                check.check_id,
                'artifacts',
                'run.jsonl',
              );
              if (!existsSync(runPath)) continue;
              const generated = readFileSync(
                join(
                  gradesRoot,
                  grade.grade_id,
                  'checks',
                  check.check_id,
                  'rubric.md',
                ),
                'utf8',
              );
              const parsedGenerated = parseRubric(generated);
              expect(parsedGenerated.description).toBe(
                parseRubric(rubricText).description,
              );
              const wire = compactWireText(readFileSync(runPath, 'utf8'));
              expect(wire).toContain(
                'keep this shared rubric context in every generated subset.',
              );
              for (const criterion of parsedGenerated.criteria)
                expect(wire).toContain(compactWireText(criterion.text));
            }
          }
        }
        assertInventory(source.path, source.originalFiles);
      }

      expect(repairCount).toBe(1);
      const repairedGrade = grades.find(
        (grade) =>
          grade.source_path === resolve(sources[0]!.path) &&
          grade.checks.some((check) => check.check_id === 'gauntlet-whole'),
      );
      const repairedCheck = repairedGrade?.checks[0];
      expect(repairedCheck).toBeDefined();
      const repairedRun = readFileSync(
        join(
          gradesRoot,
          repairedGrade!.grade_id,
          'checks',
          repairedCheck!.check_id,
          'artifacts',
          'run.jsonl',
        ),
        'utf8',
      );
      expect(repairedRun).toContain('assessment_report_repaired');
      expect(repairedRun).toContain('reasoning markup');

      // A finite pending loopback response exercises the real Gauntlet timeout
      // path. Unknown usage must survive as an operational indeterminate.
      timeoutMode = true;
      const timeoutRecipe = join(root, 'timeout.yaml');
      writeRecipe(timeoutRecipe, [
        '  - id: gauntlet-timeout',
        '    checker: gauntlet-assess',
        '    criteria: [criterion-001, criterion-002]',
        '    timeout_seconds: 7',
        '    credential: loopback',
        '    config: {}',
      ]);
      const timeout = await runGradeCli({
        sources: [sources[1]!.path],
        recipe: timeoutRecipe,
        gradesRoot,
        credentials: credentialsPath,
        gauntlet,
        cli,
        home,
      });
      expect(timeout.status).toBe(2);
      const timeoutGrade = readGrades(gradesRoot).find(
        (grade) =>
          grade.source_path === resolve(sources[1]!.path) &&
          grade.checks.some((check) => check.check_id === 'gauntlet-timeout'),
      );
      expect(timeoutGrade).toMatchObject({
        status: 'completed',
        summary: 'indeterminate',
      });
      expect(timeoutGrade?.checks[0]).toMatchObject({
        status: 'timed_out',
        usage: { value: null, complete: false },
      });
      assertInventory(sources[1]!.path, sources[1]!.originalFiles);

      const observedLaunches = readLaunchEvents(launchEvents);
      expect(observedLaunches).toContain('cli');
      expect(observedLaunches).toContain('gauntlet');
      expect(observedLaunches).toContain('custom');
      expect(
        observedLaunches.filter((boundary) => boundary === 'cli'),
      ).toHaveLength(3);
      expect(
        observedLaunches.filter((boundary) => boundary === 'gauntlet').length,
      ).toBeGreaterThan(0);
      expect(
        observedLaunches.filter((boundary) => boundary === 'custom'),
      ).toHaveLength(3);
      const subjectLaunches = observedLaunches.filter(
        (boundary) => boundary === 'subject',
      ).length;
      expect(subjectLaunches).toBe(0);
      expect(
        observedLaunches.filter((boundary) =>
          ['setup', 'checks'].includes(boundary),
        ),
      ).toEqual([]);
      expect(
        observedLaunches.filter(
          (boundary) =>
            ![
              'cli',
              'gauntlet',
              'custom',
              'subject',
              'setup',
              'checks',
            ].includes(boundary),
        ),
      ).toEqual([]);

      // This is a positive process-boundary observation from the actual CLI
      // child, rather than an empty logfile inference. The only children the
      // retained grader is allowed to launch here are Gauntlet and the custom
      // checker; setup/check/subject sentinels must remain untouched.
      const processLaunches = readProcessLaunchEvents(processEvents);
      expect(processLaunches.length).toBeGreaterThan(0);
      const expectedCheckerCommands = new Set([
        resolve(gauntlet),
        resolve(customChecker),
      ]);
      expect(
        processLaunches.every((event) =>
          expectedCheckerCommands.has(event.command),
        ),
      ).toBe(true);
      expect(
        processLaunches.filter((event) => event.command === resolve(gauntlet))
          .length,
      ).toBeGreaterThan(0);
      expect(
        processLaunches.filter(
          (event) => event.command === resolve(customChecker),
        ),
      ).toHaveLength(3);
      expect(
        processLaunches.filter((event) =>
          [
            join(sources[0]!.path, 'setup.sh'),
            join(sources[0]!.path, 'checks.sh'),
            join(sources[0]!.path, 'coding-agent-launcher.sh'),
          ].includes(event.command),
        ),
      ).toEqual([]);
    } finally {
      await deferred.stop(server);
    }
  },
  120_000,
);
