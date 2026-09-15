import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type {
  CriterionResult,
  GradeRecord,
  Json,
  Recipe,
  Rubric,
} from '../contracts/grading.ts';
import {
  GradeRecordSchema,
  RecipeSchema,
  RubricSchema,
} from '../contracts/grading.ts';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readRegular(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`grade history file is not a regular file: ${path}`);
  }
  return readFileSync(path, 'utf8');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function record(value: Json | unknown): Record<string, Json> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('grade request must be a JSON object');
  }
  return value as Record<string, Json>;
}

function stringValue(value: Json | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function requestFor(
  gradeDir: string,
  grade: GradeRecord,
): Record<string, Json> {
  const selectedDir = resolve(gradeDir);
  if (basename(selectedDir) !== grade.grade_id) {
    throw new Error('grade directory name does not match terminal grade');
  }
  const requestPath = join(selectedDir, 'request.json');
  const body = readRegular(requestPath);
  let request: Record<string, Json>;
  try {
    request = record(JSON.parse(body) as unknown);
  } catch (error: unknown) {
    throw new Error(`grade request is invalid: ${message(error)}`);
  }
  if (request['status'] !== 'frozen') {
    throw new Error('terminal grade is not bound to a frozen request');
  }
  if (request['grade_id'] !== grade.grade_id) {
    throw new Error('grade request ID does not match terminal grade');
  }
  if (request['source_path'] !== grade.source_path) {
    throw new Error('grade request source does not match terminal grade');
  }
  if (sha256(body) !== grade.request_sha256) {
    throw new Error('grade request digest does not match terminal grade');
  }
  return request;
}

function requestRubric(request: Record<string, Json>): Rubric | null {
  const value = request['rubric'];
  if (value === null || value === undefined) return null;
  return RubricSchema.parse(value);
}

function requestRecipe(request: Record<string, Json>): Recipe | null {
  const value = request['recipe'];
  if (value === null || value === undefined) return null;
  return RecipeSchema.parse(value);
}

function cost(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? 'unknown'
    : `$${value.toFixed(6)}`;
}

function criterionText(
  rubric: Rubric | null,
  criterionId: string,
): string | null {
  return (
    rubric?.criteria.find((criterion) => criterion.criterion_id === criterionId)
      ?.text ?? null
  );
}

function renderCriterion(
  row: CriterionResult,
  rubric: Rubric | null,
): string[] {
  const lines = [
    `  ${row.criterion_id}  ${row.verdict}${
      criterionText(rubric, row.criterion_id) === null
        ? ''
        : `  ${criterionText(rubric, row.criterion_id)}`
    }`,
  ];
  if (row.observation.length > 0)
    lines.push(`    observation: ${row.observation}`);
  if (row.basis.length > 0) lines.push(`    basis: ${row.basis}`);
  if (row.limitations.length > 0)
    lines.push(`    limitations: ${row.limitations}`);
  if (row.evidence.length === 0) {
    lines.push('    evidence: none');
  } else {
    lines.push(
      `    evidence: ${row.evidence
        .map(
          (ref) =>
            `${ref.kind}:${ref.path}${ref.quote === undefined ? '' : ` (${ref.quote})`}`,
        )
        .join(', ')}`,
    );
  }
  return lines;
}

/** Render one terminal grade after validating its request/record binding. */
export function renderGrade(gradeDir: string, rawGrade: GradeRecord): string {
  const grade = GradeRecordSchema.parse(rawGrade);
  const request = requestFor(gradeDir, grade);
  const rubric = requestRubric(request);
  const recipe = requestRecipe(request);
  const lines: string[] = [
    `grade ${grade.grade_id}`,
    `status      ${grade.status}`,
    `summary     ${grade.summary}`,
    `source      ${grade.source?.path ?? grade.source_path}`,
    `source mode ${grade.source?.mode ?? 'unknown'}`,
  ];
  if (rubric === null) {
    lines.push('rubric      unavailable');
  } else {
    lines.push(`rubric      ${rubric.card_id} · ${rubric.title}`);
    lines.push(`rubric sha  ${rubric.sha256}`);
  }
  if (recipe === null) {
    lines.push('recipe      unavailable');
  } else {
    const recipePath = stringValue(request['recipe_path']);
    lines.push(
      `recipe      ${recipe.name}${recipePath === null ? '' : ` (${recipePath})`}`,
    );
    lines.push(
      `recipe sha  ${sha256(stringValue(request['recipe_bytes']) ?? '')}`,
    );
  }
  lines.push(`request sha ${grade.request_sha256}`);

  let knownTotal = 0;
  let hasUnknown = false;
  lines.push('checkers');
  for (const check of grade.checks) {
    const estimate = check.usage.value?.est_cost_usd ?? null;
    if (estimate === null) hasUnknown = true;
    else {
      knownTotal += estimate;
      if (!check.usage.complete) hasUnknown = true;
    }
    lines.push(
      `  ${check.check_id}  ${check.status}  cleanup=${check.cleanup_complete ? 'complete' : 'incomplete'}  cost=${cost(estimate)}`,
    );
    if (check.error !== null) lines.push(`    error: ${check.error}`);
    if (check.artifacts.length > 0) {
      lines.push(
        `    artifacts: ${check.artifacts.map((artifact) => artifact.path).join(', ')}`,
      );
    }
  }
  lines.push(`grading spend (known)  ${cost(knownTotal)}`);
  if (hasUnknown) lines.push('grading spend (unknown)  present');
  if (grade.error !== null) lines.push(`error       ${grade.error}`);
  lines.push('criteria');
  for (const row of grade.criteria) lines.push(...renderCriterion(row, rubric));
  return `${lines.join('\n')}\n`;
}

function requestSummary(request: Record<string, Json>): string {
  const recipe = requestRecipe(request);
  return recipe?.name ?? 'unavailable';
}

/** Render immutable and incomplete allocations in deterministic directory order. */
export function renderGradeHistory(
  entries: readonly {
    gradeDir: string;
    request: Record<string, Json>;
    grade: GradeRecord | null;
    state: 'terminal' | 'incomplete';
  }[],
): string {
  const lines = ['grade history'];
  let knownTotal = 0;
  let hasUnknown = false;
  const countedGradeIds = new Set<string>();
  const terminal: {
    entry: (typeof entries)[number];
    rubricSha: string | null;
  }[] = [];
  for (const entry of entries) {
    const rubricValue = entry.request['rubric'];
    const rubric =
      rubricValue === null || rubricValue === undefined
        ? null
        : (() => {
            const parsed = RubricSchema.safeParse(rubricValue);
            return parsed.success ? parsed.data : null;
          })();
    const rubricSha = rubric?.sha256 ?? null;
    const id =
      stringValue(entry.request['grade_id']) ??
      entry.grade?.grade_id ??
      'unknown';
    const source =
      stringValue(entry.request['source_path']) ??
      entry.grade?.source_path ??
      'unknown';
    lines.push(`${id}  ${entry.state}`);
    lines.push(`  source  ${source}`);
    lines.push(`  recipe  ${requestSummary(entry.request)}`);
    lines.push(
      `  rubric  ${rubric === null ? 'unavailable' : `${rubric.card_id} · ${rubric.title} (${rubric.sha256})`}`,
    );
    if (entry.grade === null) {
      // A live allocation may have launched work before the controller
      // stopped. Without a terminal record its unaccounted spend is unknown.
      hasUnknown = true;
      continue;
    }
    lines.push(`  created ${entry.grade.created_at}`);
    lines.push(`  finished ${entry.grade.finished_at}`);
    lines.push(
      `  summary ${entry.grade.summary}  status=${entry.grade.status}`,
    );
    if (entry.grade.error !== null) lines.push(`  error ${entry.grade.error}`);
    for (const check of entry.grade.checks) {
      const estimate = check.usage.value?.est_cost_usd ?? null;
      if (estimate === null) hasUnknown = true;
      else {
        if (!countedGradeIds.has(id)) knownTotal += estimate;
        if (!check.usage.complete) hasUnknown = true;
      }
      lines.push(
        `  check ${check.check_id} ${check.status} cleanup=${check.cleanup_complete ? 'complete' : 'incomplete'} cost=${cost(estimate)}`,
      );
      if (check.error !== null) lines.push(`    error ${check.error}`);
      if (check.artifacts.length > 0)
        lines.push(
          `    artifacts ${check.artifacts.map((artifact) => artifact.path).join(', ')}`,
        );
    }
    for (const row of entry.grade.criteria) {
      lines.push(`  criterion ${row.criterion_id} ${row.verdict}`);
      if (row.evidence.length > 0)
        lines.push(
          `    evidence ${row.evidence.map((evidence) => `${evidence.kind}:${evidence.path}`).join(', ')}`,
        );
    }
    if (!countedGradeIds.has(id)) countedGradeIds.add(id);
    if (rubricSha !== null) {
      for (let index = terminal.length - 1; index >= 0; index -= 1) {
        const prior = terminal[index];
        if (prior === undefined) continue;
        if (prior.rubricSha !== rubricSha || prior.entry.grade === null)
          continue;
        const priorRows = new Map(
          prior.entry.grade.criteria.map((row) => [row.criterion_id, row]),
        );
        for (const row of entry.grade.criteria) {
          const old = priorRows.get(row.criterion_id);
          if (old === undefined) continue;
          if (
            old.verdict !== row.verdict ||
            old.observation !== row.observation ||
            old.basis !== row.basis ||
            old.limitations !== row.limitations ||
            JSON.stringify(old.evidence) !== JSON.stringify(row.evidence)
          ) {
            lines.push(
              `  change ${row.criterion_id} ${old.verdict} -> ${row.verdict}`,
            );
          }
        }
        break;
      }
      terminal.push({ entry, rubricSha });
    }
  }
  lines.push(`grading spend (known, unique grade IDs)  ${cost(knownTotal)}`);
  if (hasUnknown) lines.push('grading spend (unknown)  present');
  return `${lines.join('\n')}\n`;
}
