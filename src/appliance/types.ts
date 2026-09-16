import { z } from 'zod';
import { CREDENTIAL_APIS, EnvVarNameSchema } from '../contracts/credential.ts';
import { RelativePathSchema, Sha256Schema } from '../contracts/grading.ts';
import { ApplianceErrorCodeSchema } from './errors.ts';

export const GraderModelSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);

// --- persisted credential request -------------------------------------------
// The durable mirror of src/credentials/scope.ts. A job's credential authority
// is persisted once, in the job record, and read back by preflight and the
// live execution binding. These schemas exist so a record cannot claim a
// delivery shape the resolver and the container boundary do not both
// understand; the contract tests round-trip real resolver output through them.

export const CredentialSelectionSchema = z.object({
  agent: z.string(),
  credential: z.string().nullable(),
});

// The arrays are .readonly() so the persisted shape is interchangeable with
// the runtime CredentialScope type in BOTH directions — a resolver-produced
// scope can be written, and a parsed record can be handed to the container
// boundary — without anyone casting between two nearly-identical types.
const AgentEnvProjectionSchema = z.object({
  destinationName: z.string(),
  sourceNames: z.array(z.string()).readonly(),
});

// Closed set: an OAuth kind outside the audited projection table has no
// container mount, so a record naming one could never be executed.
const OAuthProjectionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('codex'), mountName: z.literal('codex') }),
  z.object({ kind: z.literal('gemini'), mountName: z.literal('gemini') }),
  z.object({ kind: z.literal('antigravity'), mountName: z.literal('gemini') }),
  z.object({ kind: z.literal('kimi'), mountName: z.literal('kimi') }),
  z.object({
    kind: z.literal('pi'),
    mountName: z.literal('pi'),
    provider: z.string(),
  }),
]);

// An ASSERTED zero-material scope, not "unscoped": every field is pinned to
// its empty value, so an empty scope can never carry material.
const EmptyCredentialScopeSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('empty'),
  agent: z.null(),
  runtimeFamily: z.null(),
  credential: z.null(),
  // Exactly the empty tuple. z.tuple([]).readonly() would infer
  // `readonly never[]`, which is assignable FROM the runtime type but not
  // back TO it, so a parsed empty scope could not be handed to the container
  // boundary without a cast.
  agentEnv: z.custom<readonly []>(
    (value) => Array.isArray(value) && value.length === 0,
    { message: 'an empty credential scope must carry no agent env' },
  ),
  geminiAuthType: z.null(),
  oauth: z.null(),
});

const LiveCredentialScopeSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('live'),
  agent: z.string(),
  runtimeFamily: z.string(),
  credential: z.string(),
  agentEnv: z.array(AgentEnvProjectionSchema).readonly(),
  geminiAuthType: z.enum(['gemini-api-key', 'oauth-personal']).nullable(),
  oauth: OAuthProjectionSchema.nullable(),
});

// A grading job carries only the checker identities selected by its frozen
// recipe. It deliberately has no Coding-Agent identity and no OAuth mount:
// making a grading job look like a live subject run would widen its authority
// to unrelated subject credentials.
const GradingCheckIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'expected a safe checker id');

const GradingCredentialCheckSchema = z
  .object({
    check_id: GradingCheckIdSchema,
    credential: z.string().min(1).nullable(),
    // This is an approved source NAME in the blessed bundle, never a secret
    // value. EnvVarNameSchema rejects values such as `fixture-key` and keeps
    // the transport's public scope free of credential material.
    api_key_env: EnvVarNameSchema.refine(
      (name) => name !== 'OBOL_PRICING_DIR',
      'grading credential source cannot override protected runtime environment: OBOL_PRICING_DIR',
    ).nullable(),
    api: z.enum(CREDENTIAL_APIS).nullable(),
    model: z.string().min(1).nullable(),
    endpoint: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine((check, ctx) => {
    if (check.credential === null) {
      if (
        check.api_key_env !== null ||
        check.api !== null ||
        check.model !== null ||
        check.endpoint !== null
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'credential-free grading checks must carry null credential metadata',
        });
      }
      return;
    }
    if (
      check.api_key_env === null ||
      check.api === null ||
      check.model === null
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'credentialed grading checks require an API-key source name, API, and model',
      });
    }
  });

export const GradingCredentialScopeSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal('grading'),
    agent: z.null(),
    oauth: z.null(),
    checks: z
      .array(GradingCredentialCheckSchema)
      .readonly()
      .superRefine((checks, ctx) => {
        const seen = new Set<string>();
        checks.forEach((check, index) => {
          if (seen.has(check.check_id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, 'check_id'],
              message: `duplicate grading check id: ${check.check_id}`,
            });
          }
          seen.add(check.check_id);
        });
      }),
  })
  .strict();
export type GradingCredentialScope = z.infer<
  typeof GradingCredentialScopeSchema
>;

/** Frozen, non-secret authority for one unattended retained grading job. */
export const ApplianceGradeRequestSchema = z
  .object({
    run_paths: z.array(z.string().min(1)).min(1),
    recipe_path: z.string().min(1),
    recipe_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    evals_sha: z.string().regex(/^[a-f0-9]{40}$/),
    gauntlet_sha: z.string().regex(/^[a-f0-9]{40}$/),
    grades_root: z.string().min(1),
    scope: GradingCredentialScopeSchema,
  })
  .strict()
  .superRefine((request, ctx) => {
    const unique = new Set(request.run_paths);
    if (unique.size !== request.run_paths.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['run_paths'],
        message: 'grading request cannot select a retained run more than once',
      });
    }
    if (!request.recipe_path.startsWith('/')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recipe_path'],
        message: 'grading recipe path must be absolute',
      });
    }
    if (!request.grades_root.startsWith('/')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['grades_root'],
        message: 'grading output root must be absolute',
      });
    }
    request.run_paths.forEach((path, index) => {
      if (!path.startsWith('/')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['run_paths', index],
          message: 'retained run paths must be absolute',
        });
      }
    });
  });
export type ApplianceGradeRequest = z.infer<typeof ApplianceGradeRequestSchema>;

export const GradingMountsSchema = z
  .object({
    inputHostRoot: z.string().min(1),
    inputContainerRoot: z.string().min(1),
    gradesHostRoot: z.string().min(1),
    gradesContainerRoot: z.string().min(1),
  })
  .strict()
  .superRefine((mounts, ctx) => {
    for (const [name, value] of Object.entries(mounts)) {
      if (!value.startsWith('/') || value.includes('\0')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: 'grading mount roots must be absolute paths without NUL',
        });
      }
    }
  });
export type GradingMounts = z.infer<typeof GradingMountsSchema>;

/** Internal grading-only mount for the normalized evidence mirror. The
 * public GradingMounts shape intentionally remains the exact four retained
 * input/output fields used by the job request. */
export const GradingEvidenceMountSchema = z
  .object({
    evidenceHostRoot: z.string().min(1),
    evidenceContainerRoot: z.string().min(1),
  })
  .strict()
  .superRefine((mount, ctx) => {
    if (
      !mount.evidenceHostRoot.startsWith('/') ||
      mount.evidenceHostRoot.includes('\0')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['evidenceHostRoot'],
        message: 'grading evidence root must be absolute without NUL',
      });
    }
    if (
      !mount.evidenceContainerRoot.startsWith('/') ||
      mount.evidenceContainerRoot.includes('\0')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['evidenceContainerRoot'],
        message: 'grading evidence container root must be absolute without NUL',
      });
    }
  });
export type GradingEvidenceMount = z.infer<typeof GradingEvidenceMountSchema>;

/** Private supervisor manifest binding each translated source to its
 * normalized evidence mirror and digest. This is never part of a public
 * checker or grade record. */
export const GradingEvidenceManifestSchema = z
  .object({
    schema_version: z.literal(1),
    inputs: z
      .array(
        z
          .object({
            source_path: z.string().min(1),
            evidence_path: RelativePathSchema,
            sha256: Sha256Schema,
            source_context_path: RelativePathSchema.optional(),
            source_context_sha256: Sha256Schema.optional(),
          })
          .strict()
          .superRefine((entry, ctx) => {
            if (
              (entry.source_context_path === undefined) !==
              (entry.source_context_sha256 === undefined)
            ) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                  'grading source context path and digest must be provided together',
              });
            }
          }),
      )
      .readonly(),
  })
  .strict();
export type GradingEvidenceManifest = z.infer<
  typeof GradingEvidenceManifestSchema
>;

export interface GradingCredentialMaterial {
  readonly scope: GradingCredentialScope;
  readonly privateRoot: string;
  readonly checkerEnvFiles: Record<string, string>;
}

export const CredentialScopeSchema = z.discriminatedUnion('kind', [
  EmptyCredentialScopeSchema,
  LiveCredentialScopeSchema,
  GradingCredentialScopeSchema,
]);

export const ApplianceConfigSchema = z.object({
  root: z.string(),
  evals: z.object({
    path: z.string(),
    remote: z.string(),
    ref: z.string(),
  }),
  superpowers: z.object({
    path: z.string(),
    remote: z.string(),
  }),
  gauntlet: z.object({
    path: z.string(),
    remote: z.string(),
    ref: z.string(),
  }),
  credential_bundle: z.object({
    name: z.literal('blessed'),
    path: z.string(),
  }),
  container: z.object({
    name: z.string(),
    results_root: z.string(),
  }),
  grading_root: z.string().optional(),
  live_spend_lock: z.string().optional(),
});
export type ApplianceConfig = z.infer<typeof ApplianceConfigSchema>;

export const CredentialBundleMetadataSchema = z.object({
  bundle_id: z.string(),
  rotated_at: z.string(),
  providers: z.array(z.string()),
  note: z.string().optional(),
});
export type CredentialBundleMetadata = z.infer<
  typeof CredentialBundleMetadataSchema
>;

export const JobStatusSchema = z.enum([
  'preflighting',
  'queued',
  'running',
  'stopping',
  'done',
  'failed',
  'cancelled',
  'lost',
  'quarantined',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const ApplianceCommandKindSchema = z.enum([
  'prepare',
  'run',
  'run-all',
  'grade',
  'import',
  'prune',
  'campaign-run',
]);
export type ApplianceCommandKind = z.infer<typeof ApplianceCommandKindSchema>;

export const JobCampaignSchema = z.object({
  campaign_id: z.string().min(1),
  campaign_dir: z.string().min(1),
  evals_sha: z.string().regex(/^[0-9a-f]{40}$/),
  helper_sha: z.string().regex(/^[0-9a-f]{40}$/),
  image_ref: z.string().min(1),
  image_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type JobCampaign = z.infer<typeof JobCampaignSchema>;

export const REV_RECOVERY_STATUSES = [
  'recorded',
  'recovered',
  'tree_only',
  'inferred',
  'unknown',
] as const;

// What an imported run knows about its own provenance. This block exists
// because an imported run cannot honestly fill in RefSnapshot: it predates the
// appliance, ran on local credentials, and in many cases had no rev recorded at
// all. Loosening RefSnapshotSchema to hold partial data would weaken the
// guarantee it exists to give live jobs, so the uncertainty lives here instead,
// named explicitly.
export const OriginSchema = z.object({
  kind: z.literal('imported'),
  imported_at: z.string(),
  source_host: z.string(),
  source_path: z.string(),
  superpowers_sha: z.string().nullable(),
  superpowers_tree_sha: z.string().nullable(),
  inferred_superpowers_sha: z.string().nullable(),
  rev_recovery: z.enum(REV_RECOVERY_STATUSES),
  harness_rev: z.string().nullable(),
  scenario: z.string().nullable(),
  coding_agent: z.string().nullable(),
  credential: z.string().nullable(),
});
export type Origin = z.infer<typeof OriginSchema>;

export const RefSnapshotSchema = z.object({
  superpowers_requested_ref: z.string(),
  superpowers_resolved_sha: z.string(),
  evals_ref: z.string(),
  evals_resolved_sha: z.string(),
  gauntlet_ref: z.string(),
  gauntlet_built_sha: z.string(),
});
export type RefSnapshot = z.infer<typeof RefSnapshotSchema>;

export const GradingDispatchSchema = z
  .object({
    requested_run_paths: z.array(z.string()),
    container_run_paths: z.array(z.string()),
    refused_run_paths: z.array(z.string()),
    grade_dirs: z.array(z.string()),
  })
  .strict();
export type GradingDispatch = z.infer<typeof GradingDispatchSchema>;

const JobCredentialBundleSchema = z.object({
  name: z.literal('blessed'),
  bundle_id: z.string(),
});

const JobContainerSchema = z.object({
  name: z.string(),
  id: z.string().nullable(),
  image_id: z.string().nullable(),
  mount_signature: z.string(),
  // Task 9 records the public mount roots needed to recover a grading lease;
  // the credential root itself remains runtime-only.
  grading_mounts: GradingMountsSchema.nullable().optional(),
  grading_evidence_mount: GradingEvidenceMountSchema.nullable().optional(),
});

// The durable container evidence a job carries: snake-case, and nullable in
// the ID it never recorded on older records. It deliberately embeds NO scope —
// the job's top-level credential_scope is the only persisted authority — and
// it is not a runnable lease. `leaseToJobContainerEvidence` and
// `liveLeaseFromJob` convert between this and the in-memory ContainerLease;
// preflight builds it only through this type, so the interface and the
// persisted shape cannot drift apart.
export interface JobContainerEvidence {
  readonly name: string;
  readonly id: string | null;
  readonly image_id: string | null;
  readonly mount_signature: string;
  readonly grading_mounts?: GradingMounts | null | undefined;
  readonly grading_evidence_mount?: GradingEvidenceMount | null | undefined;
}

const GradingContainerCaptureSchema = z
  .object({
    name: z.string().min(1),
    id: z.string().regex(/^[0-9a-f]{64}$/),
    rollback: z
      .object({ status: z.literal('failed'), error: z.string().min(1) })
      .strict(),
    settlement: z.discriminatedUnion('status', [
      z.object({ status: z.literal('pending'), error: z.null() }).strict(),
      z.object({ status: z.literal('removed'), error: z.null() }).strict(),
      z
        .object({ status: z.literal('failed'), error: z.string().min(1) })
        .strict(),
    ]),
  })
  .strict();
export type GradingContainerCapture = z.infer<
  typeof GradingContainerCaptureSchema
>;

// A signalable process group id: `kill -0/-INT -- -PGID` targets the whole
// group, so 0 (caller's group), 1 (init), negatives, and non-integers are
// never recordable. runRecordedContainerLifecycle repeats this exact check at
// its own runtime boundary before any signal is issued.
export const ProcessGroupIdSchema = z.number().int().safe().gt(1);

const JobProcessSchema = z.object({
  host_pid: z.number().int(),
  host_pgid: ProcessGroupIdSchema,
  container_pid: z.number().int().nullable(),
  container_pgid: ProcessGroupIdSchema.nullable(),
});

const JobProgressSchema = z.object({
  last_heartbeat_at: z.string().nullable(),
  running: z.number().int().nullable(),
  done: z.number().int().nullable(),
  queued: z.number().int().nullable(),
});

export const JobRecordSchema = z.object({
  schema_version: z.literal(1),
  job_id: z.string(),
  kind: ApplianceCommandKindSchema,
  status: JobStatusSchema,
  created_at: z.string(),
  updated_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  requester: z.object({
    agent: z.string().nullable(),
    thread: z.string().nullable().optional(),
    task: z.string().nullable().optional(),
    host_user: z.string(),
    remote_identity: z.string(),
  }),
  command: z.object({
    argv: z.array(z.string()),
    sanitized: z.boolean(),
  }),
  request: z.object({
    superpowers_ref: z.string(),
  }),
  // The one authoritative credential request, written in the INITIAL atomic
  // job.json and never patched afterwards: what was selected, what that
  // resolved to, and the evals HEAD it resolved against (Task 5 refuses to
  // execute if the checkout has since moved). The defaults exist ONLY so
  // records written before these fields parse — as null, never as a
  // fabricated scope. Every writer supplies all three explicitly; see the
  // kind-discriminated CreateJobRequest in jobs.ts.
  credential_selection: CredentialSelectionSchema.nullable().default(null),
  credential_scope: CredentialScopeSchema.nullable().default(null),
  credential_scope_source_evals_sha: z.string().nullable().default(null),
  grading_request: ApplianceGradeRequestSchema.nullable().optional(),
  grading_dispatch: GradingDispatchSchema.nullable().optional(),
  campaign: JobCampaignSchema.nullable().default(null),
  refs: RefSnapshotSchema.nullable(),
  credential_bundle: JobCredentialBundleSchema.nullable(),
  container: JobContainerSchema.nullable(),
  // A creation ID whose inspection never produced a verified lease. Kept
  // separate from `container` so expected topology is never reported as
  // observed evidence. Optional for records written before grading.
  grading_container_capture:
    GradingContainerCaptureSchema.nullable().optional(),
  process: JobProcessSchema.nullable(),
  artifacts: z.object({
    run_id: z.string().nullable(),
    batch_id: z.string().nullable(),
    grade_dirs: z.array(z.string()).optional(),
    stdout_log: z.string(),
    stderr_log: z.string(),
    provenance: z.string(),
  }),
  progress: JobProgressSchema.nullable(),
  // Present only on imported jobs; absent on anything this appliance ran.
  origin: OriginSchema.optional(),
  result: z.object({
    exit_code: z.number().int().nullable(),
    summary: z.string().nullable(),
  }),
  error: z
    .object({
      code: ApplianceErrorCodeSchema,
      step: z.string(),
      message: z.string(),
    })
    .nullable(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export const LockRecordSchema = z.object({
  schema_version: z.literal(1).optional(),
  job_id: z.string(),
  name: z.enum(['run.lock', 'sync.lock']),
  host: z.string(),
  pid: z.number().int(),
  pgid: z.number().int(),
  started_at: z.string(),
  command: ApplianceCommandKindSchema,
  refs: RefSnapshotSchema.nullable(),
});
export type LockRecord = z.infer<typeof LockRecordSchema>;

export const ProvenanceRecordSchema = z
  .object({
    schema_version: z.literal(1),
    job_id: z.string(),
    created_at: z.string(),
    refs: RefSnapshotSchema,
    credential_bundle: z.object({
      name: z.literal('blessed'),
      bundle_id: z.string(),
    }),
    container: JobContainerSchema.extend({
      code_mounts_read_only: z.boolean(),
    }),
    // Supplied explicitly from the job's own scope: live provenance is
    // derived from the reread record after its evidence is committed, so this
    // cannot disagree with the job. The null default reads records written
    // before the field existed.
    credential_scope: CredentialScopeSchema.nullable().default(null),
    tool_versions_path: z.string().nullable(),
    tool_versions_text: z.string().nullable(),
    requester: z.object({
      agent: z.string().nullable().optional(),
      thread: z.string().nullable().optional(),
      task: z.string().nullable().optional(),
      host_user: z.string(),
      remote_identity: z.string(),
    }),
    command_argv: z.array(z.string()),
  })
  .refine(
    (record) =>
      record.tool_versions_path !== null || record.tool_versions_text !== null,
    {
      message: 'tool_versions_path or tool_versions_text is required',
      path: ['tool_versions_path'],
    },
  );
export type ProvenanceRecord = z.infer<typeof ProvenanceRecordSchema>;

// Grading provenance is a separate variant because retained deterministic
// jobs may legitimately have no blessed bundle.  Its mount block records
// source/destination identity and access mode, while the private credential
// root remains an opaque destination fact: secret file paths and values never
// become public provenance.
const GradingProvenanceMountSchema = z
  .object({
    source: z.string().min(1),
    destination: z.string().min(1),
    read_only: z.boolean(),
  })
  .strict();

const GradingProvenanceCredentialMountSchema = z
  .object({
    source: z.literal('private'),
    destination: z.literal('/run/quorum/grading-credentials'),
    read_only: z.literal(true),
  })
  .strict();

export const GradingProvenanceRecordSchema = z
  .object({
    schema_version: z.literal(1),
    kind: z.literal('grading'),
    job_id: z.string(),
    created_at: z.string(),
    recipe: z.object({
      path: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      name: z.string().min(1),
      checks: z.array(z.unknown()).readonly(),
    }),
    sources: z
      .array(
        z.object({
          key: z.string().min(1),
          path: z.string().min(1),
          run_id: z.string().nullable(),
          mode: z.enum(['conversation', 'legacy']),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .readonly(),
    checkers: z
      .array(
        z.object({
          check_id: z.string().min(1),
          kind: z.enum(['gauntlet-assess', 'executable']),
          path: z.string().min(1),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          source_revision: z.string().nullable(),
          runtime_version: z.string().min(1),
        }),
      )
      .readonly(),
    container: JobContainerSchema.extend({
      code_mounts_read_only: z.literal(true),
      grading_mounts: GradingMountsSchema,
      grading_evidence_mount: GradingEvidenceMountSchema.nullable(),
      grading_credentials_mount:
        GradingProvenanceCredentialMountSchema.nullable(),
    }),
    mounts: z.object({
      input: GradingProvenanceMountSchema.extend({
        destination: z.literal('/run/quorum/grading-input'),
        read_only: z.literal(true),
      }),
      output: GradingProvenanceMountSchema.extend({
        destination: z.literal('/run/quorum/grading-output'),
        read_only: z.literal(false),
      }),
      code: GradingProvenanceMountSchema.extend({
        destination: z.literal('/workspace/evals'),
        read_only: z.literal(true),
      }),
      superpowers: GradingProvenanceMountSchema.extend({
        destination: z.literal('/workspace/superpowers'),
        read_only: z.literal(true),
      }),
      results: GradingProvenanceMountSchema.extend({
        destination: z.literal('/workspace/evals/results'),
        read_only: z.literal(true),
      }),
      evidence: GradingProvenanceMountSchema.extend({
        destination: z.literal('/run/quorum/grading-evidence'),
        read_only: z.literal(true),
      }).nullable(),
      credentials: GradingProvenanceCredentialMountSchema.nullable(),
    }),
    credential_bundle: z
      .object({
        name: z.literal('blessed'),
        bundle_id: z.string(),
      })
      .nullable(),
    credential_scope: GradingCredentialScopeSchema,
    tool_versions_path: z.string().nullable(),
    tool_versions_text: z.string().nullable(),
    requester: z.object({
      agent: z.string().nullable().optional(),
      thread: z.string().nullable().optional(),
      task: z.string().nullable().optional(),
      host_user: z.string(),
      remote_identity: z.string(),
    }),
    command_argv: z.array(z.string()),
  })
  .strict()
  .superRefine((record, ctx) => {
    const hasCredentialMaterial = record.credential_scope.checks.some(
      (check) => check.credential !== null,
    );
    if (hasCredentialMaterial !== (record.credential_bundle !== null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['credential_bundle'],
        message:
          'grading credential bundle identity must match whether checker material is selected',
      });
    }
    const hasCredentialMount =
      record.container.grading_credentials_mount !== null &&
      record.mounts.credentials !== null;
    if (hasCredentialMaterial !== hasCredentialMount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mounts', 'credentials'],
        message:
          'grading credential mount presence must match selected checker material',
      });
    }
    if (
      record.container.grading_evidence_mount === null ||
      record.mounts.evidence === null
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mounts', 'evidence'],
        message:
          'grading provenance requires the read-only normalized evidence mount',
      });
    }
  })
  .refine(
    (record) =>
      record.tool_versions_path !== null || record.tool_versions_text !== null,
    {
      message: 'tool_versions_path or tool_versions_text is required',
      path: ['tool_versions_path'],
    },
  );
export type GradingProvenanceRecord = z.infer<
  typeof GradingProvenanceRecordSchema
>;

// Provenance for an imported run. `kind` discriminates it from a live record,
// which has no such field, so provenance written before this existed still
// parses unchanged.
export const ImportedProvenanceRecordSchema = z.object({
  schema_version: z.literal(1),
  kind: z.literal('imported'),
  job_id: z.string(),
  created_at: z.string(),
  origin: OriginSchema,
  // Always null, written explicitly: an imported run predates this appliance
  // and received no bundle material through it. Defaulted for records written
  // before the field existed.
  credential_scope: CredentialScopeSchema.nullable().default(null),
  requester: z.object({
    agent: z.string().nullable().optional(),
    thread: z.string().nullable().optional(),
    task: z.string().nullable().optional(),
    host_user: z.string(),
    remote_identity: z.string(),
  }),
  command_argv: z.array(z.string()),
});
export type ImportedProvenanceRecord = z.infer<
  typeof ImportedProvenanceRecordSchema
>;

export const AnyProvenanceRecordSchema = z.union([
  ImportedProvenanceRecordSchema,
  ProvenanceRecordSchema,
  GradingProvenanceRecordSchema,
]);

// The structural half of a loaded appliance config: everything read and
// recovery operations (status/show/costs, jobs, locks, import, prune,
// identity-verified cancellation) need, and nothing credential-shaped. It is
// produced by loadStateConfig, which never stats or reads the credential
// bundle — so a missing, unreadable, or unsafe bundle cannot strand those
// operations. Credential-aware operations require LoadedApplianceConfig,
// whose extra `bundle` field only exists after loadCredentialConfig has
// validated the bundle boundary and read metadata.json no-follow. `bundle`
// is deliberately NOT an optional field on one shared type: the compiler,
// not a runtime check, enforces which operations may touch bundle metadata.
export interface LoadedApplianceStateConfig {
  readonly config: ApplianceConfig;
  readonly configPath: string;
  readonly paths: {
    readonly jobs: string;
    readonly locks: string;
    readonly provenance: string;
  };
}

export interface LoadedApplianceConfig extends LoadedApplianceStateConfig {
  readonly bundle: CredentialBundleMetadata;
}
