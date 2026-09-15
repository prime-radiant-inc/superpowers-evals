import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { costsJson, loadCostRows, renderCosts } from '../cli/costs.ts';
import { render } from '../cli/render.ts';
import {
  type BatchVerdict,
  batchJson,
  isBatchDir,
  renderBatch,
} from '../cli/render-batch.ts';
import { resolveTarget, ShowError } from '../cli/resolve-target.ts';
import { type GradeRecord, GradeRecordSchema } from '../contracts/grading.ts';
import { type FinalStatus, FinalVerdictSchema } from '../contracts/verdict.ts';
import { ApplianceError } from './errors.ts';
import { readJob } from './jobs.ts';
import { inspectLock } from './locks.ts';
import type {
  JobRecord,
  JobStatus,
  LoadedApplianceStateConfig,
  Origin,
} from './types.ts';

const STARTUP_GRACE_MS = 30_000;

export interface BatchSummary {
  readonly pass: number;
  readonly fail: number;
  readonly indeterminate: number;
  readonly unknown: number;
  readonly skipped: number;
}

type MutableBatchSummary = {
  -readonly [K in keyof BatchSummary]: BatchSummary[K];
};

export interface RunSummary {
  readonly final: FinalStatus;
  readonly final_reason: string;
}

export interface GradingSummary {
  readonly pass: number;
  readonly fail: number;
  readonly indeterminate: number;
  readonly refused: number;
  readonly cancelled: number;
  readonly exit_code: number | null;
}

type MutableGradingSummary = {
  -readonly [K in keyof GradingSummary]: GradingSummary[K];
};

export type StatusSummary = BatchSummary | RunSummary | GradingSummary | null;

export interface StatusPayload {
  readonly id: string;
  readonly status: JobStatus | 'running' | 'done';
  readonly appliance_failed: boolean;
  readonly summary: StatusSummary;
  readonly job: JobStatusPayload | null;
  readonly artifact: ArtifactPayload | null;
}

export interface JobStatusPayload {
  readonly job_id: string;
  readonly status: JobStatus;
  readonly run_id: string | null;
  readonly batch_id: string | null;
  readonly grade_dirs?: readonly string[];
  // Present only for imported runs, so a reader can never mistake one for
  // something this appliance executed.
  readonly origin?: Origin;
}

export interface ArtifactPayload {
  readonly type: 'batch' | 'run';
  readonly id: string;
  readonly path: string;
}

type Target =
  | {
      readonly kind: 'batch';
      readonly path: string;
      readonly id: string;
      readonly job: JobRecord | null;
    }
  | {
      readonly kind: 'run';
      readonly path: string;
      readonly id: string;
      readonly job: JobRecord | null;
    }
  | {
      readonly kind: 'job';
      readonly job: JobRecord;
    };

const BatchHeaderSchema = z.object({
  id: z.string(),
  finished_at: z.string().nullable().optional(),
});

const BatchResultSchema = z.object({
  scenario: z.string(),
  coding_agent: z.string(),
  run_id: z.string().nullable().optional(),
  skipped: z.unknown().optional(),
});

const VerdictFinalSchema = z.object({
  final: z.string(),
});

function artifactMissing(step: string, message: string): ApplianceError {
  return new ApplianceError('artifact_missing', step, message);
}

function readRequiredText(path: string, step: string): string {
  if (!existsSync(path)) {
    throw artifactMissing(step, `${path} not found`);
  }
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw artifactMissing(step, `${path}: ${message}`);
  }
}

function readRequiredJson(path: string, step: string): unknown {
  try {
    return JSON.parse(readRequiredText(path, step));
  } catch (error) {
    if (error instanceof ApplianceError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw artifactMissing(step, `${path}: ${message}`);
  }
}

function parseJson<T>(schema: z.ZodType<T>, path: string, step: string): T {
  const parsed = schema.safeParse(readRequiredJson(path, step));
  if (!parsed.success) {
    throw artifactMissing(step, `${path}: ${parsed.error.message}`);
  }
  return parsed.data;
}

function batchDir(loaded: LoadedApplianceStateConfig, batchId: string): string {
  return join(loaded.config.container.results_root, 'batches', batchId);
}

function runDir(loaded: LoadedApplianceStateConfig, runId: string): string {
  return join(loaded.config.container.results_root, runId);
}

function isRunDir(path: string): boolean {
  return existsSync(join(path, 'verdict.json'));
}

function artifactIdFromPath(path: string): string {
  const id = path.split('/').at(-1);
  return id === undefined || id === '' ? path : id;
}

function classifyResolvedTarget(path: string, job: JobRecord | null): Target {
  if (isBatchDir(path)) {
    return { kind: 'batch', path, id: artifactIdFromPath(path), job };
  }
  return { kind: 'run', path, id: artifactIdFromPath(path), job };
}

function matchingArtifactJob(
  loaded: LoadedApplianceStateConfig,
  id: string,
): JobRecord | null {
  try {
    return readJob(loaded, id);
  } catch (error) {
    if (error instanceof ApplianceError && error.code === 'job_not_found') {
      return null;
    }
    throw error;
  }
}

function jobPayload(job: JobRecord | null): JobStatusPayload | null {
  if (job === null) {
    return null;
  }
  return {
    job_id: job.job_id,
    status: job.status,
    run_id: job.artifacts.run_id,
    batch_id: job.artifacts.batch_id,
    ...(job.kind === 'grade'
      ? { grade_dirs: [...(job.artifacts.grade_dirs ?? [])] }
      : {}),
    ...(job.origin === undefined ? {} : { origin: job.origin }),
  };
}

function gradingRecords(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
): GradeRecord[] {
  if (job.kind !== 'grade') return [];
  const root = resolve(
    loaded.config.grading_root ?? join(loaded.config.root, 'grades'),
  );
  const records: GradeRecord[] = [];
  for (const rawDir of job.artifacts.grade_dirs ?? []) {
    const dir = resolve(rawDir);
    const rel = relative(root, dir);
    if (
      rel === '' ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel)
    ) {
      throw artifactMissing(
        'grading',
        `grade directory escapes configured grading root: ${rawDir}`,
      );
    }
    const path = join(dir, 'grade.json');
    if (!existsSync(path)) continue;
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('grade.json is not a regular file');
      }
      records.push(
        GradeRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8'))),
      );
    } catch (error: unknown) {
      throw artifactMissing(
        'grading',
        `${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return records;
}

function gradingSummary(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
): GradingSummary | null {
  if (job.kind !== 'grade') return null;
  const summary: MutableGradingSummary = {
    pass: 0,
    fail: 0,
    indeterminate: 0,
    refused: 0,
    cancelled: 0,
    exit_code: job.result.exit_code,
  };
  for (const grade of gradingRecords(loaded, job)) {
    if (grade.status === 'refused') summary.refused += 1;
    else if (grade.status === 'cancelled') summary.cancelled += 1;
    else if (grade.summary === 'pass') summary.pass += 1;
    else if (grade.summary === 'fail') summary.fail += 1;
    else summary.indeterminate += 1;
  }
  return summary;
}

function gradingTerminal(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
): boolean {
  if (job.kind !== 'grade') return false;
  const dirs = job.artifacts.grade_dirs ?? [];
  return dirs.length > 0 && gradingRecords(loaded, job).length === dirs.length;
}

function gradingReadout(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
): {
  readonly job_id: string;
  readonly kind: 'grade';
  readonly status: JobStatus;
  readonly result: JobRecord['result'];
  readonly requested_run_paths: readonly string[];
  readonly container_run_paths: readonly string[];
  readonly refused_run_paths: readonly string[];
  readonly grade_dirs: readonly string[];
  readonly grades: readonly GradeRecord[];
} {
  if (job.kind !== 'grade') {
    throw new Error('grading readout requires a grading job');
  }
  const request = job.grading_request;
  const dispatch = job.grading_dispatch;
  const gradeDirs = [...(job.artifacts.grade_dirs ?? [])];
  return {
    job_id: job.job_id,
    kind: 'grade',
    status: effectiveJobStatus(loaded, job, gradingTerminal(loaded, job)),
    result: job.result,
    requested_run_paths: [
      ...(dispatch?.requested_run_paths ?? request?.run_paths ?? []),
    ],
    container_run_paths: [...(dispatch?.container_run_paths ?? [])],
    refused_run_paths: [...(dispatch?.refused_run_paths ?? [])],
    grade_dirs: gradeDirs,
    grades: gradingRecords(loaded, job),
  };
}

function renderGradingReadout(
  readout: ReturnType<typeof gradingReadout>,
): string {
  const lines = [
    `grading job ${readout.job_id}`,
    `status      ${readout.status}`,
    `exit code   ${readout.result.exit_code ?? 'unknown'}`,
    `requested   ${readout.requested_run_paths.length}`,
    `dispatched  ${readout.container_run_paths.length}`,
    `refused     ${readout.refused_run_paths.length}`,
    'grades',
  ];
  if (readout.grades.length === 0) {
    lines.push('  none');
  } else {
    for (const grade of readout.grades) {
      lines.push(
        `  ${grade.grade_id}  ${grade.status}  ${grade.summary}  ${grade.source?.path ?? grade.source_path}`,
      );
      if (grade.error !== null) lines.push(`    error: ${grade.error}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function artifactPayload(target: Target): ArtifactPayload | null {
  if (target.kind === 'job') {
    return null;
  }
  return { type: target.kind, id: target.id, path: target.path };
}

function applianceFailed(status: JobStatus): boolean {
  return status === 'failed' || status === 'lost' || status === 'quarantined';
}

function isTerminalStatus(status: JobStatus): boolean {
  return (
    status === 'done' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'lost' ||
    status === 'quarantined'
  );
}

function hostProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ESRCH'
    ) {
      return false;
    }
    return true;
  }
}

function jobHostProcessAlive(job: JobRecord): boolean {
  const hostPgid = job.process?.host_pgid ?? null;
  if (hostPgid !== null && hostProcessAlive(-hostPgid)) {
    return true;
  }
  const hostPid = job.process?.host_pid ?? null;
  return hostPid !== null && hostProcessAlive(hostPid);
}

function jobRunLockActive(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
): boolean {
  const lock = inspectLock(join(loaded.paths.locks, 'run.lock'));
  return lock.state === 'active' && lock.record?.job_id === job.job_id;
}

function inStartupGrace(job: JobRecord): boolean {
  if (job.process !== null) {
    return false;
  }
  const updatedAt = Date.parse(job.updated_at);
  return (
    Number.isFinite(updatedAt) && Date.now() - updatedAt < STARTUP_GRACE_MS
  );
}

function effectiveJobStatus(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
  hasTerminalArtifact: boolean,
): JobStatus {
  if (isTerminalStatus(job.status)) {
    return job.status;
  }
  if (hasTerminalArtifact) {
    return 'done';
  }
  if (jobRunLockActive(loaded, job) || jobHostProcessAlive(job)) {
    return job.status;
  }
  if (inStartupGrace(job)) {
    return job.status;
  }
  return 'lost';
}

function resolveJobArtifact(
  loaded: LoadedApplianceStateConfig,
  id: string,
): Target {
  const job = readJob(loaded, id);
  if (job.artifacts.batch_id !== null) {
    return {
      kind: 'batch',
      path: batchDir(loaded, job.artifacts.batch_id),
      id: job.artifacts.batch_id,
      job,
    };
  }
  if (job.artifacts.run_id !== null) {
    return {
      kind: 'run',
      path: runDir(loaded, job.artifacts.run_id),
      id: job.artifacts.run_id,
      job,
    };
  }
  return { kind: 'job', job };
}

function resolveSummaryTarget(
  loaded: LoadedApplianceStateConfig,
  id: string,
): Target {
  const resultsRoot = loaded.config.container.results_root;
  const gradeJob = matchingArtifactJob(loaded, id);
  if (gradeJob?.kind === 'grade') {
    return { kind: 'job', job: gradeJob };
  }
  if (id.startsWith('job-')) {
    return resolveJobArtifact(loaded, id);
  }
  if (id.startsWith('batch-')) {
    return {
      kind: 'batch',
      path: batchDir(loaded, id),
      id,
      job: matchingArtifactJob(loaded, id),
    };
  }
  const directRunPath = runDir(loaded, id);
  if (isRunDir(directRunPath)) {
    return {
      kind: 'run',
      path: directRunPath,
      id,
      job: matchingArtifactJob(loaded, id),
    };
  }
  try {
    const path = resolveTarget(id, resultsRoot);
    return classifyResolvedTarget(
      path,
      matchingArtifactJob(loaded, artifactIdFromPath(path)),
    );
  } catch (error) {
    if (error instanceof ShowError) {
      throw artifactMissing('artifact', error.message);
    }
    if (error instanceof Error) {
      throw artifactMissing('artifact', error.message);
    }
    throw error;
  }
}

function requireBatchArtifacts(batchPath: string): void {
  readRequiredText(join(batchPath, 'batch.json'), 'batch');
  readRequiredText(join(batchPath, 'results.jsonl'), 'batch');
}

function emptyBatchSummary(): BatchSummary {
  return {
    pass: 0,
    fail: 0,
    indeterminate: 0,
    unknown: 0,
    skipped: 0,
  };
}

function readBatchHeader(batchPath: string): z.infer<typeof BatchHeaderSchema> {
  return parseJson(BatchHeaderSchema, join(batchPath, 'batch.json'), 'batch');
}

function verdictFromRun(
  runPath: string,
  step = 'verdict',
): z.infer<typeof FinalVerdictSchema> {
  return parseJson(FinalVerdictSchema, join(runPath, 'verdict.json'), step);
}

function isCountedVerdict(
  value: string,
): value is Exclude<BatchVerdict, 'skipped' | 'unknown'> {
  return value === 'pass' || value === 'fail' || value === 'indeterminate';
}

function cellVerdict(
  resultsRoot: string,
  runId: string | null,
): keyof BatchSummary {
  if (runId === null) {
    return 'unknown';
  }
  const verdictPath = join(resultsRoot, runId, 'verdict.json');
  if (!existsSync(verdictPath)) {
    return 'unknown';
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(verdictPath, 'utf8'));
  } catch {
    return 'unknown';
  }
  const parsed = VerdictFinalSchema.safeParse(raw);
  if (!parsed.success || !isCountedVerdict(parsed.data.final)) {
    return 'unknown';
  }
  return parsed.data.final;
}

function batchSummary(
  loaded: LoadedApplianceStateConfig,
  batchPath: string,
): {
  readonly header: z.infer<typeof BatchHeaderSchema>;
  readonly summary: BatchSummary;
} {
  const header = readBatchHeader(batchPath);
  const text = readRequiredText(join(batchPath, 'results.jsonl'), 'batch');
  const summary: MutableBatchSummary = emptyBatchSummary();
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw artifactMissing('batch', `${batchPath}/results.jsonl: ${message}`);
    }
    const row = BatchResultSchema.safeParse(raw);
    if (!row.success) {
      throw artifactMissing(
        'batch',
        `${batchPath}/results.jsonl: ${row.error.message}`,
      );
    }
    if (row.data.skipped) {
      summary.skipped += 1;
      continue;
    }
    summary[
      cellVerdict(loaded.config.container.results_root, row.data.run_id ?? null)
    ] += 1;
  }
  return { header, summary };
}

function costsTarget(target: Target): string | undefined {
  if (target.kind === 'job') {
    return undefined;
  }
  return target.path;
}

export function statusPayload(
  loaded: LoadedApplianceStateConfig,
  id: string,
): StatusPayload {
  const target = resolveSummaryTarget(loaded, id);
  if (target.kind === 'job') {
    const terminal =
      target.job.kind === 'grade' ? gradingTerminal(loaded, target.job) : false;
    const status = effectiveJobStatus(loaded, target.job, terminal);
    return {
      id,
      status,
      appliance_failed: applianceFailed(status),
      summary:
        target.job.kind === 'grade' ? gradingSummary(loaded, target.job) : null,
      job: jobPayload(target.job),
      artifact: null,
    };
  }

  if (target.kind === 'batch') {
    const header = readBatchHeader(target.path);
    const artifactTerminal = header.finished_at !== null;
    const status =
      target.job === null
        ? artifactTerminal
          ? 'done'
          : 'running'
        : effectiveJobStatus(loaded, target.job, artifactTerminal);
    const resultsPath = join(target.path, 'results.jsonl');
    const summary =
      existsSync(resultsPath) || artifactTerminal || isTerminalStatus(status)
        ? batchSummary(loaded, target.path).summary
        : emptyBatchSummary();
    return {
      id,
      status,
      appliance_failed: target.job !== null ? applianceFailed(status) : false,
      summary,
      job: jobPayload(target.job),
      artifact: artifactPayload(target),
    };
  }

  const verdict = verdictFromRun(target.path);
  const status =
    target.job === null ? 'done' : effectiveJobStatus(loaded, target.job, true);
  return {
    id,
    status,
    appliance_failed: target.job !== null ? applianceFailed(status) : false,
    summary: {
      final: verdict.final,
      final_reason: verdict.final_reason,
    },
    job: jobPayload(target.job),
    artifact: artifactPayload(target),
  };
}

export function showPayload(
  loaded: LoadedApplianceStateConfig,
  id: string,
  json: boolean,
): string | unknown {
  const target = resolveSummaryTarget(loaded, id);
  if (target.kind === 'job') {
    if (target.job.kind === 'grade') {
      const readout = gradingReadout(loaded, target.job);
      return json ? readout : renderGradingReadout(readout);
    }
    throw artifactMissing('artifact', `${id} has no run or batch artifact`);
  }
  if (target.kind === 'batch') {
    requireBatchArtifacts(target.path);
    return json
      ? batchJson(target.path)
      : renderBatch({
          batchDir: target.path,
          resultsRoot: loaded.config.container.results_root,
          color: false,
        });
  }

  if (json) {
    return readRequiredJson(join(target.path, 'verdict.json'), 'verdict');
  }
  const verdict = verdictFromRun(target.path);
  return render(verdict, target.path, { color: false, mode: 'full' });
}

export function costsPayload(
  loaded: LoadedApplianceStateConfig,
  id: string,
  json: boolean,
): string | unknown {
  const target = resolveSummaryTarget(loaded, id);
  if (target.kind === 'job') {
    if (target.job.kind === 'grade') {
      const readout = gradingReadout(loaded, target.job);
      let known = 0;
      let priced = 0;
      let unpriced = 0;
      for (const grade of readout.grades) {
        for (const check of grade.checks) {
          const estimate = check.usage.value?.est_cost_usd ?? null;
          if (estimate === null || !check.usage.complete) {
            unpriced += 1;
          } else {
            priced += 1;
            known += estimate;
          }
        }
      }
      const payload = {
        kind: 'grading' as const,
        job_id: readout.job_id,
        status: readout.status,
        exit_code: readout.result.exit_code,
        grade_dirs: readout.grade_dirs,
        grades: readout.grades,
        aggregate: {
          grading_cost_usd: priced > 0 ? known : null,
          priced,
          unpriced,
        },
      };
      if (json) return payload;
      return `${[
        `grading costs ${readout.job_id}`,
        `status      ${readout.status}`,
        `exit code   ${readout.result.exit_code ?? 'unknown'}`,
        `known spend ${priced > 0 ? `$${known.toFixed(6)}` : 'unknown'}`,
        `checks      ${priced + unpriced}`,
      ].join('\n')}\n`;
    }
    throw artifactMissing('artifact', `${id} has no run or batch artifact`);
  }
  try {
    const rows = loadCostRows(
      costsTarget(target),
      loaded.config.container.results_root,
    );
    return json
      ? costsJson(rows)
      : renderCosts(rows, { color: false, withGauntlet: false });
  } catch (error) {
    if (error instanceof ShowError) {
      throw artifactMissing('artifact', error.message);
    }
    if (error instanceof Error) {
      throw artifactMissing('artifact', error.message);
    }
    throw error;
  }
}
