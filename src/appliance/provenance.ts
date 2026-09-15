import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ApplianceError } from './errors.ts';
import { atomicWriteJson } from './fs.ts';
import { readJob } from './jobs.ts';
import {
  type GradingEvidenceMount,
  GradingEvidenceMountSchema,
  type GradingMounts,
  GradingMountsSchema,
  GradingProvenanceRecordSchema,
  type JobRecord,
  type LoadedApplianceStateConfig,
  type ProvenanceRecord,
  ProvenanceRecordSchema,
} from './types.ts';

// The only material provenance cannot read back off the job: the tool
// versions the probe container reported. Everything else — refs, bundle,
// container evidence, credential scope, requester, argv — is derived from the
// record, so a retry heals the derived file without a caller being able to
// restate any of it.
export interface ProvenanceToolVersions {
  readonly path: string | null;
  readonly text: string | null;
}

function artifactProvenanceTargets(
  loaded: LoadedApplianceStateConfig,
  job: JobRecord,
): string[] {
  const targets: string[] = [];
  if (job.artifacts.run_id !== null) {
    const runDir = join(
      loaded.config.container.results_root,
      job.artifacts.run_id,
    );
    if (existsSync(runDir)) {
      targets.push(join(runDir, 'appliance-provenance.json'));
    }
  }
  if (job.artifacts.batch_id !== null) {
    const batchDir = join(
      loaded.config.container.results_root,
      'batches',
      job.artifacts.batch_id,
    );
    if (existsSync(batchDir)) {
      targets.push(join(batchDir, 'appliance-provenance.json'));
    }
  }
  return targets;
}

export function provenancePath(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
): string {
  return join(loaded.paths.provenance, `${jobId}.json`);
}

function requireCommitted<T>(value: T | null, jobId: string, what: string): T {
  if (value === null) {
    throw new ApplianceError(
      'config_invalid',
      'provenance',
      `job ${jobId} has not committed its ${what}; provenance is derived from the job, never from the caller`,
    );
  }
  return value;
}

/**
 * Write the live provenance record for a job that has already committed its
 * evidence. The caller names the job; this reads the record for itself, so
 * every durable field — refs, bundle, container evidence, the authoritative
 * credential scope, the requester, the argv — comes off disk at write time.
 * A caller cannot hand in a stale copy or a fabricated one, this file can
 * never disagree with the record it describes, and a failed write can be
 * retried from the job alone.
 *
 * Read-only code-mount evidence is provenance-only: it is a property of how
 * the appliance mounts code, not of the job, so it is stated here rather than
 * duplicated into durable job evidence.
 */
export function writeProvenance(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
  toolVersions: ProvenanceToolVersions,
): string {
  const job = readJob(loaded, jobId);
  const path = provenancePath(loaded, job.job_id);
  const container = requireCommitted(
    job.container,
    job.job_id,
    'container evidence',
  );
  const record: ProvenanceRecord = ProvenanceRecordSchema.parse({
    schema_version: 1,
    job_id: job.job_id,
    created_at: new Date().toISOString(),
    refs: requireCommitted(job.refs, job.job_id, 'refs'),
    credential_bundle: requireCommitted(
      job.credential_bundle,
      job.job_id,
      'credential bundle',
    ),
    container: { ...container, code_mounts_read_only: false },
    credential_scope: job.credential_scope,
    tool_versions_path: toolVersions.path,
    tool_versions_text: toolVersions.text,
    requester: job.requester,
    command_argv: [...job.command.argv],
  });

  atomicWriteJson(path, record);
  for (const target of artifactProvenanceTargets(loaded, job)) {
    atomicWriteJson(target, record);
  }
  return path;
}

export interface GradingProvenanceArgs {
  readonly recipe: {
    readonly path: string;
    readonly sha256: string;
    readonly name: string;
    readonly checks: readonly unknown[];
  };
  readonly sources: readonly {
    readonly key: string;
    readonly path: string;
    readonly run_id: string | null;
    readonly mode: 'conversation' | 'legacy';
    readonly sha256: string;
  }[];
  readonly checkers: readonly {
    readonly check_id: string;
    readonly kind: 'gauntlet-assess' | 'executable';
    readonly path: string;
    readonly sha256: string;
    readonly source_revision: string | null;
    readonly runtime_version: string;
  }[];
  readonly mounts: GradingMounts;
  readonly gradingEvidenceMount?: GradingEvidenceMount | null;
  /** Presence only; the path and JSON files stay private runtime state. */
  readonly gradingCredentialRoot?: string | null;
  readonly toolVersions?: ProvenanceToolVersions;
}

/**
 * Write the grading provenance variant from a recorded grading job.  The
 * public record binds the job's exact frozen grading scope, container ID and
 * mount signature to recipe/source/checker identities.  The credential
 * transport is represented only by its fixed private destination and
 * read-only bit; privateRoot, per-check file names, and all env values remain
 * outside the record.
 */
export function writeGradingProvenance(
  loaded: LoadedApplianceStateConfig,
  jobId: string,
  args: GradingProvenanceArgs,
): string {
  const job = readJob(loaded, jobId);
  const scope = job.credential_scope;
  if (scope === null || scope.kind !== 'grading') {
    throw new ApplianceError(
      'config_invalid',
      'provenance',
      `job ${jobId} does not carry a grading credential scope`,
    );
  }
  const container = requireCommitted(
    job.container,
    job.job_id,
    'container evidence',
  );
  const hasCredentialMaterial = scope.checks.some(
    (check) => check.credential !== null,
  );
  if (hasCredentialMaterial !== (job.credential_bundle !== null)) {
    throw new ApplianceError(
      'config_invalid',
      'provenance',
      `job ${jobId} has grading credential material/bundle identity mismatch`,
    );
  }
  const mounts = GradingMountsSchema.parse(args.mounts);
  const evidenceMount =
    args.gradingEvidenceMount === undefined ||
    args.gradingEvidenceMount === null
      ? null
      : GradingEvidenceMountSchema.parse(args.gradingEvidenceMount);
  if (evidenceMount === null) {
    throw new ApplianceError(
      'config_invalid',
      'provenance',
      `job ${jobId} has no normalized grading evidence mount`,
    );
  }
  const credentialsMount =
    args.gradingCredentialRoot === undefined ||
    args.gradingCredentialRoot === null
      ? null
      : {
          source: 'private' as const,
          destination: '/run/quorum/grading-credentials' as const,
          read_only: true as const,
        };
  if (hasCredentialMaterial && credentialsMount === null) {
    throw new ApplianceError(
      'config_invalid',
      'provenance',
      `job ${jobId} has grading credential material but no private transport root`,
    );
  }
  if (!hasCredentialMaterial && credentialsMount !== null) {
    throw new ApplianceError(
      'config_invalid',
      'provenance',
      `job ${jobId} has a grading credential mount for a credential-free scope`,
    );
  }
  const toolVersions = args.toolVersions ?? {
    path: null,
    text: 'grading provenance tool versions unavailable',
  };
  const record = GradingProvenanceRecordSchema.parse({
    schema_version: 1,
    kind: 'grading',
    job_id: job.job_id,
    created_at: new Date().toISOString(),
    recipe: args.recipe,
    sources: args.sources,
    checkers: args.checkers,
    container: {
      ...container,
      code_mounts_read_only: true,
      grading_mounts: mounts,
      grading_evidence_mount: evidenceMount,
      grading_credentials_mount: credentialsMount,
    },
    mounts: {
      input: {
        source: mounts.inputHostRoot,
        destination: mounts.inputContainerRoot,
        read_only: true,
      },
      output: {
        source: mounts.gradesHostRoot,
        destination: mounts.gradesContainerRoot,
        read_only: false,
      },
      code: {
        source: loaded.config.evals.path,
        destination: '/workspace/evals',
        read_only: true,
      },
      superpowers: {
        source: loaded.config.superpowers.path,
        destination: '/workspace/superpowers',
        read_only: true,
      },
      results: {
        source: loaded.config.container.results_root,
        destination: '/workspace/evals/results',
        read_only: true,
      },
      evidence:
        evidenceMount === null
          ? null
          : {
              source: evidenceMount.evidenceHostRoot,
              destination: evidenceMount.evidenceContainerRoot,
              read_only: true,
            },
      credentials: credentialsMount,
    },
    credential_bundle: job.credential_bundle,
    credential_scope: scope,
    tool_versions_path: toolVersions.path,
    tool_versions_text: toolVersions.text,
    requester: job.requester,
    command_argv: [...job.command.argv],
  });
  const path = provenancePath(loaded, job.job_id);
  atomicWriteJson(path, record);
  return path;
}
