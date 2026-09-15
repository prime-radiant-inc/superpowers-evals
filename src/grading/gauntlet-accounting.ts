import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CheckerUsage, TokenUsage } from '../contracts/grading.ts';
import { estimateUsageSidecar } from '../obol/index.ts';
import { reconcileAssessmentAccounting } from '../runner/role-usage.ts';

export type AssessmentAccountingResult = {
  usage: CheckerUsage;
  reconciliation: ReturnType<typeof reconcileAssessmentAccounting> | null;
  knownUsagePath: string | null;
  error: string | null;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readSidecar(outDir: string, name: string): string {
  try {
    return readFileSync(join(outDir, name), 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/**
 * Reconcile a producer assessment's logical/physical journals and price only
 * the valid physical usage rows. The source sidecars are never rewritten: the
 * filtered projection is a disposable input to obol, so accepted judgments
 * and known spend survive malformed tails or an incomplete retry.
 */
export async function readAssessmentAccounting(
  outDir: string,
  started: boolean,
  scratchDir: string,
): Promise<AssessmentAccountingResult> {
  if (!started) {
    return {
      usage: { value: null, complete: false },
      reconciliation: null,
      knownUsagePath: null,
      error: null,
    };
  }

  let reconciliation: ReturnType<typeof reconcileAssessmentAccounting>;
  try {
    reconciliation = reconcileAssessmentAccounting({
      runJsonl: readSidecar(outDir, 'run.jsonl'),
      usageJsonl: readSidecar(outDir, 'usage.jsonl'),
      attemptsJsonl: readSidecar(outDir, 'assessment-attempts.jsonl'),
    });
  } catch (error: unknown) {
    return {
      usage: { value: null, complete: false },
      reconciliation: null,
      knownUsagePath: null,
      error: errorMessage(error),
    };
  }

  const knownUsagePath = join(resolve(scratchDir), 'usage.jsonl');
  try {
    mkdirSync(resolve(scratchDir), { recursive: true, mode: 0o700 });
    writeFileSync(knownUsagePath, reconciliation.knownUsageJsonl, {
      mode: 0o600,
    });
  } catch (error: unknown) {
    return {
      usage: { value: null, complete: false },
      reconciliation,
      knownUsagePath,
      error: errorMessage(error),
    };
  }

  let value: TokenUsage | null = null;
  let pricingError: string | null = null;
  try {
    value = await estimateUsageSidecar(knownUsagePath);
  } catch (error: unknown) {
    // A pricing failure is separate from report eligibility. Preserve the
    // reconciliation and any judgments; only the cost field is incomplete.
    pricingError = errorMessage(error);
  }

  // A non-null Obol value can still contain known tokens whose model rates are
  // absent. Keep that value for known-cost reporting, while making the
  // completeness flag useful to callers that need all retained spend priced.
  const pricingComplete =
    value !== null &&
    value.est_cost_usd !== null &&
    value.unpriced_models.length === 0 &&
    Object.values(value.models).every((model) => model.est_cost_usd !== null);

  return {
    usage: {
      value,
      complete: reconciliation.complete && pricingComplete,
    },
    reconciliation,
    knownUsagePath,
    error: reconciliation.error ?? pricingError,
  };
}
