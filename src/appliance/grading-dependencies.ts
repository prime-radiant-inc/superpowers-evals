import { resolve } from 'node:path';
import type { CommandRunner } from '../agents/command-runner.ts';
import type { Recipe } from '../contracts/grading.ts';
import { type PinnedGitFile, verifyPinnedGitFile } from './git.ts';
import type { LoadedApplianceStateConfig } from './types.ts';

export interface GradingDependency extends PinnedGitFile {
  readonly kind: 'recipe' | 'rubric' | 'checker';
}

/** Verify every file whose bytes can change the meaning of a frozen recipe. */
export function verifyGradingDependencies(args: {
  readonly loaded: LoadedApplianceStateConfig;
  readonly recipe: Recipe;
  readonly recipePath: string;
  readonly evalsSha: string;
  readonly runner: CommandRunner;
}): readonly GradingDependency[] {
  const paths: Array<{ kind: GradingDependency['kind']; path: string }> = [
    { kind: 'recipe', path: resolve(args.recipePath) },
  ];
  if (args.recipe.rubric !== 'retained') {
    paths.push({ kind: 'rubric', path: resolve(args.recipe.rubric) });
  }
  for (const check of args.recipe.checks) {
    if (check.checker !== 'gauntlet-assess') {
      paths.push({ kind: 'checker', path: resolve(check.checker) });
    }
  }
  const seen = new Set<string>();
  const dependencies: GradingDependency[] = [];
  for (const item of paths) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    dependencies.push({
      kind: item.kind,
      ...verifyPinnedGitFile({
        repoPath: args.loaded.config.evals.path,
        commit: args.evalsSha,
        path: item.path,
        label: `grading ${item.kind}`,
        runner: args.runner,
      }),
    });
  }
  return dependencies;
}
