import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type GradingCredentialScope,
  GradingCredentialScopeSchema,
} from '../appliance/types.ts';
import { GradeRecordSchema } from '../contracts/grading.ts';
import { getEnv } from '../env.ts';
import { listGradeHistory } from '../grading/history.ts';
import { gradingExitCode } from '../grading/recipe.ts';
import { gradeRetainedRuns } from '../grading/service.ts';
import { repoRoot } from '../paths.ts';
import { renderGrade, renderGradeHistory } from './render-grade.ts';

export type GradeCommandOptions = {
  readonly grader: string;
  readonly gradesRoot: string;
  readonly credentialsFile?: string;
  readonly gauntletBin?: string;
  readonly gradingCredentialScope?: GradingCredentialScope;
  readonly gradingCredentialsDir?: string;
};

export type GradesCommandOptions = {
  readonly gradesRoot: string;
  readonly json: boolean;
};

function regular(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() === true && !stat.isSymbolicLink();
}

function directory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isDirectory() === true && !stat.isSymbolicLink();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function credentialsPath(explicit: string | undefined): string {
  return resolve(explicit ?? join(repoRoot(), 'credentials.yaml'));
}

function gauntletBinary(explicit: string | undefined): string {
  return explicit ?? 'gauntlet';
}

function gradingContainerOptions(): {
  readonly gradingContainer?: boolean;
  readonly gradingEvidence?: {
    readonly root: string;
    readonly manifestPath: string;
  };
  readonly gradingCredentialsDir?: string;
  readonly gradingCredentialScope?: GradingCredentialScope;
} {
  const marker = getEnv('QUORUM_GRADING_CONTAINER');
  const manifest = getEnv('QUORUM_GRADING_EVIDENCE_MANIFEST');
  const credentials = getEnv('QUORUM_GRADING_CREDENTIALS_DIR');
  const scopeTransport = getEnv('QUORUM_GRADING_SCOPE_B64');
  if (marker !== undefined && marker !== '1') {
    throw new Error('invalid QUORUM_GRADING_CONTAINER marker');
  }
  if (marker === undefined) {
    if (
      manifest !== undefined ||
      credentials !== undefined ||
      scopeTransport !== undefined
    ) {
      throw new Error(
        'grading container controls require QUORUM_GRADING_CONTAINER=1',
      );
    }
    return {};
  }
  if (manifest === undefined || !manifest.startsWith('/')) {
    throw new Error(
      'grading container mode requires QUORUM_GRADING_EVIDENCE_MANIFEST',
    );
  }
  if (scopeTransport === undefined || scopeTransport === '') {
    throw new Error('grading container mode requires QUORUM_GRADING_SCOPE_B64');
  }
  let gradingCredentialScope: GradingCredentialScope;
  try {
    gradingCredentialScope = GradingCredentialScopeSchema.parse(
      JSON.parse(Buffer.from(scopeTransport, 'base64').toString('utf8')),
    );
  } catch (error: unknown) {
    throw new Error(
      `invalid QUORUM_GRADING_SCOPE_B64: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return {
    gradingContainer: true,
    gradingEvidence: { root: dirname(manifest), manifestPath: manifest },
    gradingCredentialScope,
    ...(credentials === undefined
      ? {}
      : { gradingCredentialsDir: credentials }),
  };
}

/** Recognize only an explicitly named grade directory or grade.json path. */
export function gradeDirectoryTarget(target: string): string | null {
  const absolute = resolve(target);
  if (basename(absolute) === 'grade.json' && regular(absolute)) {
    return dirname(absolute);
  }
  if (directory(absolute) && regular(join(absolute, 'grade.json'))) {
    return absolute;
  }
  return null;
}

export function isGradeTarget(target: string): boolean {
  return gradeDirectoryTarget(target) !== null;
}

function readGrade(gradeDir: string) {
  const path = join(resolve(gradeDir), 'grade.json');
  if (!regular(path)) throw new Error(`grade.json is missing: ${path}`);
  return GradeRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** Render a grade selected by the explicit show-path interception. */
export function renderGradeTarget(target: string, json = false): string {
  const gradeDir = gradeDirectoryTarget(target);
  if (gradeDir === null)
    throw new Error(`could not resolve grade target: ${target}`);
  const grade = readGrade(gradeDir);
  // renderGrade performs the request digest/identity binding even for JSON
  // output. The old verdict --json path intentionally keeps its opaque parser.
  renderGrade(gradeDir, grade);
  return json
    ? `${JSON.stringify(grade, null, 2)}\n`
    : renderGrade(gradeDir, grade);
}

/** Run the ordinary retained-grade command with one controller-owned signal. */
export async function gradeCommand(
  runPaths: readonly string[],
  options: GradeCommandOptions,
): Promise<number> {
  const controller = new AbortController();
  let receivedSignal: 'SIGINT' | 'SIGTERM' | null = null;
  const interrupt = (signal: 'SIGINT' | 'SIGTERM'): void => {
    receivedSignal ??= signal;
    controller.abort();
  };
  const onInterrupt = (): void => interrupt('SIGINT');
  const onTerminate = (): void => interrupt('SIGTERM');
  const signalExitCode = (): 130 | 143 | null =>
    receivedSignal === 'SIGINT'
      ? 130
      : receivedSignal === 'SIGTERM'
        ? 143
        : null;
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    const container = gradingContainerOptions();
    if (
      container.gradingCredentialScope !== undefined &&
      options.gradingCredentialScope !== undefined &&
      JSON.stringify(container.gradingCredentialScope) !==
        JSON.stringify(options.gradingCredentialScope)
    ) {
      throw new Error(
        'grading credential scope conflicts with QUORUM_GRADING_SCOPE_B64',
      );
    }
    const grades = await gradeRetainedRuns({
      runPaths: [...runPaths],
      recipePath: resolve(options.grader),
      gradesRoot: options.gradesRoot,
      credentialsPath: credentialsPath(options.credentialsFile),
      gauntletBin: gauntletBinary(options.gauntletBin),
      signal: controller.signal,
      ...(options.gradingCredentialScope === undefined
        ? {}
        : { gradingCredentialScope: options.gradingCredentialScope }),
      ...(options.gradingCredentialsDir === undefined
        ? {}
        : { gradingCredentialsDir: options.gradingCredentialsDir }),
      ...container,
    });
    for (const grade of grades) {
      process.stdout.write(
        renderGrade(join(options.gradesRoot, grade.grade_id), grade),
      );
    }
    return signalExitCode() ?? gradingExitCode(grades);
  } catch (error: unknown) {
    process.stderr.write(`error: ${errorMessage(error)}\n`);
    return signalExitCode() ?? 2;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
}

export function gradesCommand(
  runPath: string,
  options: GradesCommandOptions,
): number {
  try {
    const entries = listGradeHistory(runPath, options.gradesRoot);
    process.stdout.write(
      options.json
        ? `${JSON.stringify(entries, null, 2)}\n`
        : renderGradeHistory(entries),
    );
    return 0;
  } catch (error: unknown) {
    process.stderr.write(`error: ${errorMessage(error)}\n`);
    return 1;
  }
}
