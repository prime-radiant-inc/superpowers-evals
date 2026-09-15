import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  type CriterionResult,
  type GradeRecord,
  type GradeSummary,
  type Recipe,
  RecipeSchema,
  type Rubric,
  RubricSchema,
} from '../contracts/grading.ts';
import { parseRubric, splitRubric } from './rubric.ts';

export { parseRubric, splitRubric };

/** Parse and resolve an already-admitted recipe byte string. */
export function loadRecipeBytes(path: string, bytes: string): Recipe {
  const absolutePath = resolve(path);
  let raw: unknown;
  try {
    raw = parseYaml(bytes);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot load grading recipe ${absolutePath}: ${reason}`);
  }
  try {
    const recipe = RecipeSchema.parse(raw);
    const recipeDirectory = dirname(absolutePath);
    return RecipeSchema.parse({
      ...recipe,
      rubric:
        recipe.rubric === 'retained'
          ? recipe.rubric
          : resolve(recipeDirectory, recipe.rubric),
      checks: recipe.checks.map((check) => ({
        ...check,
        checker:
          check.checker === 'gauntlet-assess'
            ? check.checker
            : resolve(recipeDirectory, check.checker),
      })),
    });
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid grading recipe ${absolutePath}: ${reason}`);
  }
}

export function loadRecipe(path: string): Recipe {
  const absolutePath = resolve(path);
  let bytes: string;
  try {
    bytes = readFileSync(absolutePath, 'utf8');
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot load grading recipe ${absolutePath}: ${reason}`);
  }
  return loadRecipeBytes(absolutePath, bytes);
}

export function validateAssignments(recipe: Recipe, rubric: Rubric): void {
  const parsedRecipe = RecipeSchema.parse(recipe);
  const parsedRubric = RubricSchema.parse(rubric);
  const expected = parsedRubric.criteria.map(
    (criterion) => criterion.criterion_id,
  );
  const assigned = parsedRecipe.checks.flatMap((check) => check.criteria);
  if (
    new Set(assigned).size !== assigned.length ||
    assigned.length !== expected.length ||
    expected.some((criterionId) => !assigned.includes(criterionId))
  ) {
    throw new Error('Recipe must assign every rubric criterion exactly once');
  }
}

export function gradeSummary(rows: readonly CriterionResult[]): GradeSummary {
  if (rows.length === 0) return 'indeterminate';
  if (rows.some((row) => row.verdict === 'fail')) return 'fail';
  if (rows.every((row) => row.verdict === 'pass')) return 'pass';
  return 'indeterminate';
}

export function gradingExitCode(grades: readonly GradeRecord[]): 0 | 1 | 2 {
  if (grades.length === 0) return 2;

  let semanticFailure = false;
  for (const grade of grades) {
    if (grade.status !== 'completed' || grade.source === null) return 2;
    if (
      grade.checks.some(
        (check) =>
          check.status !== 'completed' ||
          check.result === null ||
          !check.cleanup_complete,
      )
    ) {
      return 2;
    }
    if (
      grade.criteria.length === 0 ||
      grade.criteria.some(
        (criterion) =>
          criterion.verdict === 'unclear' ||
          criterion.verdict === 'not_assessed',
      )
    ) {
      return 2;
    }
    if (gradeSummary(grade.criteria) === 'fail') semanticFailure = true;
  }
  return semanticFailure ? 1 : 0;
}
