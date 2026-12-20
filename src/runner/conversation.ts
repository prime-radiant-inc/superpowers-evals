import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { DshCaptureError, exportDshSessions } from '../agents/dsh-capture.ts';
import type { SuperpowersSpec } from '../agents/superpowers.ts';
import {
  captureTokenUsage,
  captureToolCalls,
  type snapshotDir,
} from '../capture/index.ts';
import { snapshotConversationOutput } from '../capture/output.ts';
import { compareRecords } from '../check/manifest.ts';
import { runPhase } from '../checks/index.ts';
import { compose } from '../composer.ts';
import type { CheckManifest } from '../contracts/check-manifest.ts';
import {
  type ConversationRecord,
  ConversationRecordSchema,
  EvidenceIndexSchema,
  type GauntletRoles,
  GauntletRolesSchema,
} from '../contracts/conversation.ts';
import type { Connection, PreparedGrade } from '../contracts/grading.ts';
import {
  type CheckRecord,
  type FinalVerdict,
  type GauntletLayer,
  GauntletLayerSchema,
  type RunError,
  type RunErrorStage,
} from '../contracts/verdict.ts';
import { buildRunEconomics } from '../economics.ts';
import { resolveGauntletLauncher } from '../grading/gauntlet.ts';
import {
  type AssessmentAccountingResult,
  readAssessmentAccounting,
} from '../grading/gauntlet-accounting.ts';
import { prepareConversationInput } from '../grading/input.ts';
import { parseRubric } from '../grading/recipe.ts';
import { runPreparedGrade } from '../grading/service.ts';
import { allocateInitialGrade } from '../grading/store.ts';
import type { AtifNormalizationContext } from '../normalize/context.ts';
import { estimateUsageSidecar } from '../obol/index.ts';
import { type AssessmentBudget, durationMs } from '../story-meta.ts';
import { projectConversationStory } from './conversation-input.ts';
import { invokeGauntletRole, type RoleRecordStore } from './gauntlet-role.ts';
import { type RunIdentity, writePhase } from './phase.ts';

export type PreparedConversation = {
  runDir: string;
  scenarioDir: string;
  storyPath: string;
  launcherPath: string;
  workdir: string;
  launchCwd: string;
  runHomeDir: string;
  configDir: string;
  codingAgent: string;
  normalizer: 'claude' | 'codex' | 'pi' | 'dsh';
  normalizationContext?: AtifNormalizationContext | undefined;
  logDir: string;
  logGlob: string;
  snapshot: ReturnType<typeof snapshotDir>;
  // Session ids already present in the agent home before the run, for harnesses
  // whose session store must be exported post-run (dsh). Absent for every
  // normalizer that writes plain JSONL the snapshot/diff path already reads.
  sessionSnapshot?: ReadonlySet<string> | undefined;
  checksSh: string;
  checksRepoRoot: string;
  preRecords: CheckRecord[];
  expectedChecks: CheckManifest | null;
  checkScratchRoot?: string;
  superpowers?: SuperpowersSpec;
  gauntletBin: string;
  graderModel: string;
  maxTime: string;
  assessmentBudget: AssessmentBudget;
  envBase: Readonly<Record<string, string | undefined>>;
  shouldStop: () => boolean;
  identity: RunIdentity;
};

type ConversationRunState = {
  /** Accounting already reconciled by the shared assessment adapter. */
  assessmentAccounting: AssessmentAccountingResult | null;
};

export function readConversationRecord(
  runDir: string,
): ConversationRecord | null {
  try {
    return ConversationRecordSchema.parse(
      JSON.parse(readFileSync(join(runDir, 'conversation.json'), 'utf8')),
    );
  } catch {
    return null;
  }
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}
// Gauntlet's persisted record is authoritative. Only missing or invalid records
// need a Quorum fallback; a failed replacement must leave prior bytes intact.
function retainConversationRecord(
  runDir: string,
  fallback: ConversationRecord,
): ConversationRecord {
  const persisted = readConversationRecord(runDir);
  if (persisted !== null) return persisted;
  const path = join(runDir, 'conversation.json');
  const temporary = join(runDir, `conversation-${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(fallback, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return fallback;
}

function runId(scenario: string): string {
  if (!/^[a-zA-Z0-9-]+$/.test(scenario))
    throw new Error('invalid conversation scenario id');
  return `${scenario}_${new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(
      /\.\d{3}Z$/,
      'Z',
    )}_${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}
export function regularFile(root: string, path: string): string {
  EvidenceIndexSchema.parse({ files: [path] });
  const full = join(root, path);
  const real = realpathSync(full);
  const rel = relative(realpathSync(root), real);
  if (
    rel.startsWith('..') ||
    resolve(real) === resolve(root) ||
    !lstatSync(full).isFile()
  )
    throw new Error(`invalid evidence file: ${path}`);
  accessSync(full, constants.R_OK);
  return full;
}
const CaptureGridSchema = z.object({
  cells: z.array(z.array(z.object({ ch: z.string() }))),
});
function renderedCapture(path: string): string {
  const grid = CaptureGridSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  return grid.cells
    .map((row) =>
      row
        .map((cell) => cell.ch)
        .join('')
        .trimEnd(),
    )
    .join('\n')
    .trimEnd();
}

function definedEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function assessmentRoleStore(runDir: string): RoleRecordStore {
  const path = join(runDir, 'gauntlet-roles.json');
  return {
    read: () =>
      GauntletRolesSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
        .assessment,
    write: (assessment) => {
      const roles = GauntletRolesSchema.parse(
        JSON.parse(readFileSync(path, 'utf8')),
      );
      roles.assessment = assessment;
      writeJson(path, roles);
    },
  };
}

function fallbackAssessmentLayer(
  runDir: string,
  role: ReturnType<RoleRecordStore['read']>,
): GauntletLayer {
  const out = join(runDir, role.out_dir);
  try {
    return GauntletLayerSchema.parse({
      ...JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')),
      run_id: basename(out),
      ...(role.process_exit ? { process_exit: role.process_exit } : {}),
    });
  } catch {
    return {
      status: 'investigate',
      summary: `Assessment inconclusive: child exit ${JSON.stringify(role.process_exit)}`,
      reasoning: 'No valid allocated assessment result',
      run_id: basename(out),
      ...(role.process_exit ? { process_exit: role.process_exit } : {}),
    };
  }
}

function initialConnection(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): Connection {
  const endpoint = env['ANTHROPIC_BASE_URL'];
  return {
    model,
    api: 'anthropic',
    endpoint: endpoint === undefined || endpoint.length === 0 ? null : endpoint,
  };
}

function initialPreparedGrade(args: {
  allocation: ReturnType<typeof allocateInitialGrade>;
  input: PreparedGrade['input'];
  rubric: PreparedGrade['rubric'];
  launcher: string;
  connection: Connection;
  assessmentBudget: AssessmentBudget;
}): PreparedGrade {
  const recipe = {
    schema_version: 1 as const,
    name: 'conversation-initial-assessment',
    rubric: 'retained',
    checks: [
      {
        id: 'initial-assessment',
        checker: 'gauntlet-assess',
        criteria: args.rubric.criteria.map(
          (criterion) => criterion.criterion_id,
        ),
        timeout_seconds: args.assessmentBudget.totalMs / 1000,
        config: {},
      },
    ],
  };
  return {
    allocation: args.allocation,
    input: args.input,
    rubric: args.rubric,
    recipe,
    recipePath: null,
    recipeBytes: `${JSON.stringify(recipe, null, 2)}\n`,
    implementations: [
      {
        check_id: 'initial-assessment',
        kind: 'gauntlet-assess',
        path: args.launcher,
        sha256: createHash('sha256')
          .update(readFileSync(args.launcher))
          .digest('hex'),
        source_revision: null,
        runtime_version: Bun.version,
      },
    ],
    connections: { 'initial-assessment': args.connection },
  };
}

function compatibilityAssessmentError(
  outcome: Awaited<ReturnType<typeof runPreparedGrade>>,
): string | null {
  const execution = outcome.grade.checks[0];
  const error = execution?.error ?? outcome.grade.error;
  if (error?.startsWith('Gauntlet assessment result is invalid:')) {
    return 'Assessment inconclusive: missing or inconsistent criteria';
  }
  return error ?? null;
}

function observedStartupEvidence(
  runDir: string,
  conversationOut: string,
): ConversationRecord['evidence'] {
  const exchangePath = join(conversationOut, 'exchange.jsonl');
  if (!existsSync(exchangePath)) return null;
  const rows = readFileSync(exchangePath, 'utf8').trimEnd().split('\n');
  for (let index = rows.length - 1; index >= 0; index--) {
    try {
      const row = rows[index];
      if (row === undefined) continue;
      const event = z
        .object({
          kind: z.literal('startup'),
          status: z.enum(['observed', 'ready', 'exited', 'timed_out']),
          capture: z.string(),
        })
        .passthrough()
        .parse(JSON.parse(row));
      if (event.status !== 'observed') return null;
      const ansi = regularFile(conversationOut, event.capture);
      if (
        !event.capture.startsWith('captures/') ||
        !event.capture.endsWith('.ansi')
      )
        continue;
      const json = regularFile(
        conversationOut,
        event.capture.replace(/\.ansi$/, '.json'),
      );
      const quote = renderedCapture(json)
        .split('\n')
        .findLast((line) => line.trim() !== '')
        ?.trim();
      if (quote === undefined || quote === '') continue;
      return { path: relative(runDir, ansi), quote };
    } catch {
      /* Ignore partial, malformed, or unsafe startup evidence. */
    }
  }
  return null;
}

async function runConversation(
  a: PreparedConversation,
  state: ConversationRunState,
): Promise<FinalVerdict> {
  const evidenceRoot = join(a.runDir, 'evidence');
  const role = (out_dir: string) => ({
    out_dir,
    model: a.graderModel,
    started_at: null,
    finished_at: null,
    process_exit: null,
    stop_cause: null,
  });
  const roles: GauntletRoles = {
    conversation: role(`conversation-agent/${runId(a.identity.scenario)}`),
    assessment: role(`gauntlet-agent/results/${runId(a.identity.scenario)}`),
  };
  writeJson(join(a.runDir, 'gauntlet-roles.json'), roles);
  let conversation: ConversationRecord | null = null;
  let gauntlet: GauntletLayer | null = null;
  let checks = [...a.preRecords];
  let stage: RunErrorStage = 'setup';
  let checkError: RunError | null = null;
  let captureEmpty = true;
  const files: string[] = [];
  const index = () => {
    for (const file of files) regularFile(evidenceRoot, file);
    writeJson(
      join(evidenceRoot, 'index.json'),
      EvidenceIndexSchema.parse({ files: [...files].sort() }),
    );
  };
  const incomplete = (
    status: 'stopped' | 'timed_out' | 'errored',
    reason: string,
    evidence: ConversationRecord['evidence'] = null,
  ): ConversationRecord => ({
    status,
    endpoint: null,
    reason,
    timestamp: new Date().toISOString(),
    evidence,
  });
  const fail = (
    failureStage: RunErrorStage,
    message: string,
  ): FinalVerdict => ({
    ...compose({
      gauntlet,
      checks,
      captureEmpty,
      error: { stage: failureStage, message },
      expected: a.expectedChecks,
    }),
    ...(conversation ? { conversation } : {}),
  });
  const stopped = () => {
    conversation ??= incomplete('stopped', 'run cancelled');
    conversation = retainConversationRecord(a.runDir, conversation);
    return fail('stopped', 'run cancelled');
  };
  const stopRequested = async () => {
    if (a.shouldStop()) return true;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return a.shouldStop();
  };
  let socketRoot: string | undefined;
  try {
    const projected = projectConversationStory(
      readFileSync(a.storyPath, 'utf8'),
    );
    const input = join(a.runDir, 'conversation-input');
    mkdirSync(input, { recursive: true });
    const brief = join(input, 'user-brief.md');
    const rubric = join(input, 'rubric.md');
    writeFileSync(brief, projected.brief, { mode: 0o600 });
    writeFileSync(rubric, projected.rubric, { mode: 0o600 });
    for (const r of Object.values(roles))
      mkdirSync(join(a.runDir, r.out_dir), { recursive: true });
    if (await stopRequested()) return stopped();
    socketRoot = mkdtempSync(join(tmpdir(), 'qc-'));
    const socketPath = join(socketRoot, 's');
    const conversationOut = join(a.runDir, roles.conversation.out_dir);
    stage = 'gauntlet';
    writePhase(a.runDir, 'agent', a.identity);
    let conversationError: string | null = null;
    try {
      roles.conversation = await invokeGauntletRole({
        role: 'conversation',
        binary: a.gauntletBin,
        argv: [
          'converse',
          brief,
          '--launcher',
          a.launcherPath,
          '--workspace',
          a.launchCwd,
          '--out',
          conversationOut,
          '--completion',
          join(a.runDir, 'conversation.json'),
          '--tmux-socket',
          socketPath,
          '--model',
          `agent=${a.graderModel}`,
          ...(a.normalizer === 'claude' ? ['--startup', 'claude'] : []),
          '--max-time',
          a.maxTime,
        ],
        runDir: a.runDir,
        env: {
          ...a.envBase,
          QUORUM_AGENT_CWD: a.launchCwd,
          QUORUM_AGENT_HOME: a.runHomeDir,
        },
        deadlineMs: durationMs(a.maxTime),
        shouldStop: a.shouldStop,
        socketPath,
      });
    } catch (error) {
      conversationError =
        error instanceof Error ? error.message : String(error);
      roles.conversation = GauntletRolesSchema.parse(
        JSON.parse(readFileSync(join(a.runDir, 'gauntlet-roles.json'), 'utf8')),
      ).conversation;
    }
    conversation =
      readConversationRecord(a.runDir) ??
      incomplete(
        roles.conversation.stop_cause === 'cancelled'
          ? 'stopped'
          : roles.conversation.stop_cause === 'timed_out'
            ? 'timed_out'
            : 'errored',
        'conversation ended without a valid endpoint',
        observedStartupEvidence(a.runDir, conversationOut),
      );
    conversation = retainConversationRecord(a.runDir, conversation);
    stage = 'capture';
    // dsh stores its sessions zstd-compressed, so decompress the NEW ones into
    // the file-diffed log dir before the snapshot/diff capture below reads it.
    if (a.normalizer === 'dsh' && a.sessionSnapshot !== undefined) {
      try {
        exportDshSessions({
          dshHome: a.configDir,
          exportDir: a.logDir,
          snapshot: new Set(a.sessionSnapshot),
        });
      } catch (e: unknown) {
        if (e instanceof DshCaptureError) {
          return fail('capture', `DSH session export failed: ${e.message}`);
        }
        throw e;
      }
    }
    const capture = captureToolCalls({
      logDir: a.logDir,
      logGlob: a.logGlob,
      snapshot: a.snapshot,
      normalizer: a.normalizer,
      normalizationContext: a.normalizationContext,
      runDir: a.runDir,
      launchCwd: a.launchCwd,
    });
    await captureTokenUsage({
      logDir: a.logDir,
      logGlob: a.logGlob,
      snapshot: a.snapshot,
      normalizer: a.normalizer,
      normalizationContext: a.normalizationContext,
      runDir: a.runDir,
      launchCwd: a.launchCwd,
    });
    const retain = (source: string, target: string) => {
      const dest = join(evidenceRoot, target);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest);
      files.push(target);
    };
    for (const source of capture.sourceLogs)
      retain(
        regularFile(a.logDir, relative(a.logDir, source)),
        `native/${relative(a.logDir, source)}`,
      );
    for (const path of ['exchange.jsonl', 'captures']) {
      const source = join(conversationOut, path);
      if (!existsSync(source)) continue;
      if (path === 'captures')
        files.push(
          ...snapshotConversationOutput(
            source,
            join(evidenceRoot, 'visible/captures'),
          ).map((p) => `visible/captures/${p}`),
        );
      else retain(regularFile(conversationOut, path), `visible/${path}`);
    }
    if (conversation.evidence !== null) {
      const source = regularFile(a.runDir, conversation.evidence.path);
      const visible = relative(conversationOut, source);
      if (!visible.startsWith('captures/') || !visible.endsWith('.ansi'))
        throw new Error('completion must reference a visible ANSI capture');
      const captureJson = regularFile(
        conversationOut,
        visible.replace(/\.ansi$/, '.json'),
      );
      const rendered = renderedCapture(captureJson);
      if (!rendered.includes(conversation.evidence.quote))
        throw new Error('completion evidence is not a retained visible quote');
      writeJson(join(evidenceRoot, 'conversation.json'), {
        ...conversation,
        evidence: { ...conversation.evidence, path: `visible/${visible}` },
      });
    } else writeJson(join(evidenceRoot, 'conversation.json'), conversation);
    files.push('conversation.json');
    if (existsSync(capture.path)) retain(capture.path, 'trajectory.json');
    files.push(
      ...snapshotConversationOutput(
        a.workdir,
        join(evidenceRoot, 'output'),
      ).map((p) => `output/${p}`),
    );
    writeJson(join(evidenceRoot, 'checks.json'), checks);
    files.push('checks.json');
    index();
    captureEmpty = capture.availability !== 'available';
    if (
      roles.conversation.stop_cause === 'cancelled' ||
      (await stopRequested())
    )
      return stopped();
    if (conversationError !== null) return fail('gauntlet', conversationError);
    if (conversation.status !== 'completed')
      return fail('gauntlet', conversation.reason);
    if (
      roles.conversation.stop_cause !== null ||
      roles.conversation.process_exit?.code !== 0
    )
      return fail(
        'gauntlet',
        'conversation completed but subject cleanup was not confirmed',
      );
    if (capture.errors.length > 0 || captureEmpty)
      return fail(
        'capture',
        `native conversation capture unavailable: ${capture.errors.map((e) => e.message).join('; ')}`,
      );
    if (await stopRequested()) return stopped();
    stage = 'checks';
    writePhase(a.runDir, 'checks', a.identity);
    const post = await runPhase({
      checksSh: a.checksSh,
      phase: 'post',
      workdir: join(evidenceRoot, 'output'),
      repoRoot: a.checksRepoRoot,
      transcriptPath: capture.path,
      captureAvailability: capture.availability,
      runDir: a.runDir,
      scenarioDir: a.scenarioDir,
      configDir: a.configDir,
      codingAgent: a.codingAgent,
      superpowers: a.superpowers,
      scratchRoot: a.checkScratchRoot,
    });
    checks = [...checks, ...post.records];
    writeJson(join(evidenceRoot, 'checks.json'), checks);
    index();
    if (await stopRequested()) return stopped();
    if (post.exitCode !== 0)
      checkError = {
        stage: 'checks',
        message: `post-checks crashed (exit ${post.exitCode}): ${post.stderr}`,
      };
    if (a.expectedChecks !== null) {
      const mismatch = compareRecords(a.expectedChecks, checks);
      if (mismatch.missing.length || mismatch.unexpected.length) {
        checkError ??= {
          stage: 'checks',
          message: `expected-check manifest mismatch: ${JSON.stringify(mismatch)}`,
        };
      }
    }
    stage = 'gauntlet';
    writePhase(a.runDir, 'agent', a.identity);
    let assessmentError: string | null = null;
    let gradingOutcome: Awaited<ReturnType<typeof runPreparedGrade>> | null =
      null;
    try {
      const input = prepareConversationInput(a.runDir);
      const fullRubric = parseRubric(
        readFileSync(join(a.runDir, 'conversation-input/rubric.md'), 'utf8'),
      );
      const environment = definedEnvironment(a.envBase);
      const launcher = resolveGauntletLauncher(a.gauntletBin, environment);
      const connection = initialConnection(a.graderModel, a.envBase);
      const allocation = allocateInitialGrade(a.runDir);
      const prepared = initialPreparedGrade({
        allocation,
        input,
        rubric: fullRubric,
        launcher,
        connection,
        assessmentBudget: a.assessmentBudget,
      });
      const signal = new AbortController();
      const stopPoll = setInterval(() => {
        if (a.shouldStop()) signal.abort();
      }, 20);
      try {
        gradingOutcome = await runPreparedGrade(prepared, {
          gauntletBin: launcher,
          envForCheck: () => environment,
          connectionForCheck: () => connection,
          signal: signal.signal,
          initialGauntlet: {
            roleStore: assessmentRoleStore(a.runDir),
            outputDir: join(a.runDir, roles.assessment.out_dir),
            deadlineMs: a.assessmentBudget.totalMs,
            maxTime: `${a.assessmentBudget.totalMs}ms`,
            reportGrace: `${a.assessmentBudget.reportGraceMs}ms`,
            shouldStop: a.shouldStop,
          },
        });
      } finally {
        clearInterval(stopPoll);
      }
      if (gradingOutcome !== null && gradingOutcome.gauntlet !== null)
        state.assessmentAccounting = gradingOutcome.gauntlet.accounting;
      assessmentError = compatibilityAssessmentError(gradingOutcome);
    } catch (error) {
      assessmentError = error instanceof Error ? error.message : String(error);
    }
    roles.assessment = GauntletRolesSchema.parse(
      JSON.parse(readFileSync(join(a.runDir, 'gauntlet-roles.json'), 'utf8')),
    ).assessment;
    if (
      gradingOutcome !== null &&
      gradingOutcome.gauntlet !== null &&
      gradingOutcome.gauntlet.gauntlet !== null
    )
      gauntlet = gradingOutcome.gauntlet.gauntlet;
    else gauntlet = fallbackAssessmentLayer(a.runDir, roles.assessment);
    const processExit = roles.assessment.process_exit;
    const parentStopped = await stopRequested();
    if (roles.assessment.stop_cause === 'cancelled' || parentStopped)
      return stopped();
    if (assessmentError !== null) return fail('gauntlet', assessmentError);
    const expectedExit = gauntlet.status === 'pass' ? 0 : 1;
    if (
      processExit?.code !== expectedExit ||
      roles.assessment.stop_cause !== null
    )
      return fail(
        'gauntlet',
        'Assessment inconclusive: assessor process failed',
      );
    const criteria = gauntlet.criteria;
    if (
      !criteria?.length ||
      criteria.some(
        (c) =>
          !c.criterion.trim() ||
          !c.evidence.trim() ||
          !['pass', 'fail', 'unclear'].includes(c.verdict),
      )
    )
      return fail(
        'gauntlet',
        'Assessment inconclusive: missing or inconsistent criteria',
      );
    const expectedAssessmentStatus = criteria.some((c) => c.verdict === 'fail')
      ? 'fail'
      : criteria.every((c) => c.verdict === 'pass')
        ? 'pass'
        : 'investigate';
    if (gauntlet.status !== expectedAssessmentStatus)
      return fail(
        'gauntlet',
        'Assessment inconclusive: missing or inconsistent criteria',
      );
    const verdict = compose({
      conversation,
      gauntlet,
      checks,
      captureEmpty,
      error: checkError,
      expected: a.expectedChecks,
    });
    return { ...verdict, conversation };
  } catch (error) {
    conversation =
      readConversationRecord(a.runDir) ??
      conversation ??
      incomplete('errored', String(error));
    conversation = retainConversationRecord(a.runDir, conversation);
    return fail(stage, error instanceof Error ? error.message : String(error));
  } finally {
    if (socketRoot !== undefined)
      rmSync(socketRoot, { recursive: true, force: true });
  }
}

/** Price every role outcome, including failures before an assessment starts. */
export async function runPreparedConversation(
  a: PreparedConversation,
): Promise<FinalVerdict> {
  const state: ConversationRunState = { assessmentAccounting: null };
  let verdict = await runConversation(a, state);
  let economics: FinalVerdict['economics'] = null;
  let projectionDir: string | undefined;
  try {
    const roles = GauntletRolesSchema.parse(
      JSON.parse(readFileSync(join(a.runDir, 'gauntlet-roles.json'), 'utf8')),
    );
    const out = join(a.runDir, roles.assessment.out_dir);
    let accounting = state.assessmentAccounting;
    if (accounting === null && roles.assessment.started_at !== null) {
      projectionDir = mkdtempSync(join(a.runDir, '.assessment-pricing-'));
      accounting = await readAssessmentAccounting(out, true, projectionDir);
    }
    if (
      accounting !== null &&
      (accounting.reconciliation === null ||
        !accounting.reconciliation.reportEligible) &&
      verdict.error === null
    ) {
      const message =
        accounting.reconciliation === null
          ? 'Assessment accounting unavailable'
          : `Assessment accounting incomplete: ${accounting.reconciliation.error ?? 'missing completed logical history'}`;
      verdict = {
        ...verdict,
        ...compose({
          gauntlet: verdict.gauntlet,
          checks: verdict.checks,
          captureEmpty: false,
          error: { stage: 'gauntlet', message },
          expected: a.expectedChecks,
        }),
      };
    }
    // A disposable filtered view lets the existing obol estimator price valid
    // known rows even when the raw tail or sibling identities are invalid.
    // Producer artifacts remain untouched; this is not a second usage ledger.
    const measured = await buildRunEconomics(a.runDir, async (path) => {
      if (accounting !== null && path === join(out, 'usage.jsonl')) {
        // Never let an unreadable or failed projection fall back to the raw
        // assessment sidecar; that bypasses the physical/logical eligibility
        // gate above. A null result still lets economics retain other roles.
        return accounting.reconciliation === null ||
          accounting.knownUsagePath === null
          ? null
          : accounting.usage.value;
      }
      return estimateUsageSidecar(path);
    });
    economics =
      measured === null ? null : z.record(z.unknown()).parse(measured);
    if (
      economics !== null &&
      accounting !== null &&
      accounting.reconciliation !== null
    ) {
      economics['assessment_accounting'] = {
        ...accounting.reconciliation.accounting,
        complete: accounting.reconciliation.complete,
        error: accounting.reconciliation.error,
      };
      if (!accounting.reconciliation.complete) {
        economics['partial'] = true;
        economics['total_est_cost_usd'] = null;
      }
    }
  } catch {
    // An unreadable accounting source cannot qualify an otherwise completed
    // assessment. Cost failure also cannot erase a preexisting execution error.
    if (verdict.error === null) {
      const message = 'Assessment accounting unavailable';
      verdict = {
        ...verdict,
        ...compose({
          gauntlet: verdict.gauntlet,
          checks: verdict.checks,
          captureEmpty: false,
          error: { stage: 'gauntlet', message },
          expected: a.expectedChecks,
        }),
      };
    }
  } finally {
    if (projectionDir !== undefined)
      rmSync(projectionDir, { recursive: true, force: true });
  }
  return { ...verdict, economics };
}
