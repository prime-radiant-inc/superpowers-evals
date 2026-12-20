import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  gauntletScratchDirForRun,
  killRunTmuxServer,
} from '../agents/agy-teardown.ts';
import { AgyRateLimitWatcher } from '../agents/agy-watch.ts';
import {
  ANTIGRAVITY_RATE_LIMIT_MARKER,
  antigravityRateLimitReason,
  excludeAntigravityProjectMarker,
  prepareAntigravityLaunchCwd,
  writeAntigravitySettings,
} from '../agents/antigravity.ts';
import { RemoteExecution } from '../agents/claude-windows.ts';
import { defaultCommandRunner } from '../agents/command-runner.ts';
import {
  CopilotAgent,
  type CopilotProvisioning,
  copilotGauntletEnv,
  scanCopilotSecretLeaks,
} from '../agents/copilot.ts';
import {
  DshCaptureError,
  exportDshSessions,
  snapshotDshSessions,
} from '../agents/dsh-capture.ts';
import { geminiAuthType } from '../agents/gemini.ts';
import {
  exportHermesSessions,
  HermesCaptureError,
  snapshotHermesSessions,
} from '../agents/hermes-capture.ts';
import { xdgHomeEnv, xdgHomeSubdirs } from '../agents/home-env.ts';
import {
  CLAUDE_ENV_FILE_NAME,
  ProvisionError,
  resolveAgent,
  shellSingleQuote,
} from '../agents/index.ts';
import {
  exportOpencodeSessions,
  OpenCodeCaptureError,
  snapshotOpencodeSessions,
} from '../agents/opencode-capture.ts';
import { piCustomProviderContext } from '../agents/pi.ts';
import { writePrivateFileNoFollow } from '../agents/private-file.ts';
import { SERF_API_ENV_FILE_NAME } from '../agents/serf.ts';
import {
  type SuperpowersSpec,
  superpowersPluginArgs,
} from '../agents/superpowers.ts';
import { WindowsHost } from '../agents/windows-host.ts';
import type { AtifTrajectory } from '../atif/types.ts';
import { validateTrajectory } from '../atif/validate.ts';
import {
  type CaptureAvailability,
  type CaptureError,
  captureTokenUsage,
  captureToolCallsWithRetry,
  detectMisplacedCodexRollouts,
  detectMisplacedPiSessions,
  detectUnusablePiSessions,
  diagnoseKimiUnmatchedLogs,
  snapshotDir,
} from '../capture/index.ts';
import { readManifest } from '../check/manifest.ts';
import {
  parseCodingAgentsDirective,
  type RunPhaseResult,
  runPhase,
} from '../checks/index.ts';
import { compose } from '../composer.ts';
import type { AgentConfig } from '../contracts/agent-config.ts';
import {
  agentConfigDir,
  CodingAgentConfigError,
  loadAgentConfig,
  resolveSessionLogDir,
} from '../contracts/agent-config.ts';
import type { CampaignIdentity } from '../contracts/campaign/campaign.ts';
import type { CheckManifest } from '../contracts/check-manifest.ts';
import type { Credential } from '../contracts/credential.ts';
import type { EffortLevel } from '../contracts/effort.ts';
import { loadOsTarget } from '../contracts/os-target.ts';
import type {
  CheckRecord,
  FinalVerdict,
  GauntletLayer,
  GauntletStatus,
  RunError,
  RunErrorStage,
} from '../contracts/verdict.ts';
import { GauntletLayerSchema } from '../contracts/verdict.ts';
import { assertCampaignCredentials } from '../credentials/check.ts';
import {
  loadCredentialsFile,
  writeCredentialsSnapshot,
} from '../credentials/index.ts';
import {
  resolveApiKey,
  resolveApiKeyEnvName,
  resolveCredentialNameForAgent,
} from '../credentials/resolve.ts';
import { isSerfOpenRouterCampaignCredentialV1 } from '../credentials/serf-openrouter-profile.ts';
import { buildRunEconomics } from '../economics.ts';
import { envSnapshot, getEnv } from '../env.ts';
import { kimiLogsHaveSuperpowersSessionStart } from '../normalize/kimi.ts';
import {
  captureOpenRouterGenerations,
  type OpenRouterAttestation,
  OpenRouterAttestationError,
  openRouterGenerationIds,
} from '../openrouter/generations.ts';
import { hexNonce, nowStampUtc, repoRoot } from '../paths.ts';
import { runSetup, SetupError } from '../setup-step.ts';
import {
  type AssessmentBudget,
  assessmentBudgetFromStory,
  readQuorumMaxTime,
  readQuorumMode,
} from '../story-meta.ts';
import { populateContextDir } from './context.ts';
import {
  readConversationRecord,
  regularFile,
  runPreparedConversation,
} from './conversation.ts';
import { RunnerError, RunStoppedError } from './errors.ts';
import { gauntletEnvBase } from './gauntlet-env.ts';
import { currentRoleChild } from './gauntlet-role.ts';
import { writeAttemptManifest } from './manifest.ts';
import { type RunIdentity, writePhase } from './phase.ts';
import { collectProvenance } from './provenance.ts';
import { pruneDependencyTrees } from './prune.ts';
import { buildStoppedVerdict } from './stopped.ts';

// RunnerError lives in ./errors.ts so context.ts can throw it without a
// runner<->context import cycle. Re-exported here so it is part of this module's
// public surface.
export { RunnerError };

// Empty-capture retry/guard. A transient flush race between the Coding-Agent
// exiting and the capture diff reading its session log can otherwise become a
// permanent stage="capture" indeterminate. Bounded re-diff: worst case adds
// (attempts - 1) * delay ms to a genuinely-empty run before the per-backend
// diagnostic cascade proceeds unchanged.
const CAPTURE_RETRY_ATTEMPTS = 3;
const CAPTURE_RETRY_DELAY_MS = 2000;

// Create and return the per-run output dir
// <outRoot>/<scenario>-<agent>-<credential>-<os>-<stamp>-<nonce>/.
export function allocateRunDir(
  outRoot: string,
  scenario: string,
  agent: string,
  credential: string,
  os = 'linux',
): string {
  const dir = join(
    outRoot,
    `${scenario}-${agent}-${credential}-${os}-${nowStampUtc()}-${hexNonce()}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface GauntletArgvArgs {
  readonly storyPath: string;
  readonly targetBinary: string;
  readonly runDir: string;
  readonly maxTime?: string | undefined;
  readonly projectPrompt?: string | undefined;
  readonly tuiInputGuard?: string | undefined;
  // The Gauntlet-Agent (grader) model. Absent => the GRADER_MODEL default.
  readonly graderModel?: string | undefined;
}

// The default Gauntlet-Agent (QA grader) model, pinned explicitly rather than
// left to gauntlet's built-in default. Sonnet 5 is the current grader/control
// tier; Sonnet 4.6 is not served on Bedrock/Mantle, so pinning the grader here
// keeps the direct-API and (Phase 2) Mantle grader on the same benchmarked
// model. `--grader-model` overrides it per run (e.g. a 4.6 drift-study control).
export const GRADER_MODEL = 'claude-sonnet-5';

// Build the exact, order-stable gauntlet argv. Optional flags append only when
// present, so the argv is a pure function of its inputs.
export function buildGauntletArgv(a: GauntletArgvArgs): string[] {
  const argv = [
    'run',
    a.storyPath,
    '--adapter',
    'tui',
    '--target',
    a.targetBinary,
    '--project-dir',
    a.runDir,
    '--state-dir',
    'gauntlet-agent',
    '--silent',
    '--model',
    `agent=${a.graderModel ?? GRADER_MODEL}`,
  ];
  if (a.maxTime) {
    argv.push('--max-time', a.maxTime);
  }
  if (a.projectPrompt) {
    argv.push('--project-prompt', a.projectPrompt);
  }
  if (a.tuiInputGuard) argv.push('--tui-input-guard', a.tuiInputGuard);
  return argv;
}

// The valid gauntlet statuses quorum acts on, exactly {pass, fail, investigate}.
// Anything else (incl. 'errored', schema drift) coerces to 'investigate'.
const VALID_GAUNTLET_STATUSES = new Set<GauntletStatus>([
  'pass',
  'fail',
  'investigate',
]);

function coerceGauntletStatus(raw: unknown): GauntletStatus {
  return typeof raw === 'string' &&
    VALID_GAUNTLET_STATUSES.has(raw as GauntletStatus)
    ? (raw as GauntletStatus)
    : 'investigate';
}

// Build a GauntletLayer from the run dir's gauntlet-agent/results/<runId>/
// result.json. Iterates the run-id subdirs sorted-then-reversed and, on a
// missing/unreadable/malformed result.json, skips to the next-newest candidate.
// run_id is the DIRECTORY NAME (always concrete when a result exists), not
// result.json's optional runId field. Status outside {pass,fail,investigate}
// coerces to investigate. Returns null when no candidate yields a parseable
// result.
export function gauntletLayerFromRunDir(runDir: string): GauntletLayer | null {
  const root = join(runDir, 'gauntlet-agent', 'results');
  if (!existsSync(root)) {
    return null;
  }
  const dirs = readdirSync(root)
    .filter((name) => {
      try {
        return statSync(join(root, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
  for (const runId of dirs.reverse()) {
    const resultPath = join(root, runId, 'result.json');
    if (!existsSync(resultPath)) {
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(resultPath, 'utf8'));
    } catch {
      continue;
    }
    if (typeof data !== 'object' || data === null) {
      continue;
    }
    const record = data as Record<string, unknown>;
    const summary = record['summary'];
    const reasoning = record['reasoning'];
    const criteria = GauntletLayerSchema.shape.criteria.safeParse(
      record['criteria'],
    );
    return {
      status: coerceGauntletStatus(record['status']),
      summary: typeof summary === 'string' ? summary : '',
      reasoning: typeof reasoning === 'string' ? reasoning : '',
      run_id: runId,
      ...(criteria.success && criteria.data ? { criteria: criteria.data } : {}),
    };
  }
  return null;
}

// Kill the gauntlet tmux server driving agy for this run: locate the run's
// scratch dir (gauntletScratchDirForRun) and hand it to the killer, which
// matches the server by strict pane-path equality. The killer is injectable
// so the watcher's teardown and tests can stub the real tmux kill.
export function killGauntletTmuxForRun(
  runDir: string,
  kill: (scratchDir: string) => boolean,
): boolean {
  const scratch = gauntletScratchDirForRun(runDir);
  return scratch === null ? false : kill(scratch);
}

// Outcome of a gauntlet drive: always a layer, derived from the run dir's
// result.json (synthesized 'investigate' naming the exit when none parses).
// The exit code is not surfaced as a verdict error. A spawn-level failure
// rejects from spawnGauntlet instead.
export interface InvokeGauntletResult {
  readonly gauntlet: GauntletLayer;
}

export interface InvokeGauntletArgs extends GauntletArgvArgs {
  readonly launchCwd: string;
  // The per-run throwaway home. Exposed to the gauntlet child as
  // QUORUM_AGENT_HOME (mirroring the QUORUM_AGENT_CWD exposure) so tooling that
  // drives the agent can locate the agent's collapsed config dir.
  readonly runHomeDir: string;
  // Base env gauntlet inherits: an allowlist projection of the host env, never
  // the full snapshot (the agent under test shares the child's UID and can
  // read a peer's environment). Every agent gets the GAUNTLET_ENV_ALLOWLIST
  // projection (gauntletEnvBase); copilot passes its stricter
  // copilotGauntletEnv, which also rejects credentialed proxy URLs. There is
  // deliberately NO adapter env channel here: provision() maps are consumed
  // pre-spawn (launcher substitutions + runtime cleanup), and the only
  // overlays are the quorum-owned QUORUM_AGENT_CWD / QUORUM_AGENT_HOME,
  // applied after the base so nothing can override them.
  readonly envBase: Readonly<Record<string, string | undefined>>;
  // Snapshot-local gauntlet wrapper; when absent, the seam resolves
  // 'gauntlet' through PATH.
  readonly gauntletBin?: string | undefined;
}

// The gauntlet child currently in flight for this process (one run per process),
// so the run-command SIGINT handler can forward the signal to it before writing
// the stopped verdict. Set on spawn, cleared on exit.
let activeGauntletChild: ChildProcess | null = null;
export function currentGauntletChild(): ChildProcess | null {
  return currentRoleChild() ?? activeGauntletChild;
}

// Settled exit of the gauntlet child: the exit code (null on signal-kill),
// the terminating signal (null on a clean exit), plus the collected stderr
// (for the error message). A typed value, not a string match on stderr
// inline.
interface GauntletExit {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

// The runner-authoritative stop fact: true when a phase boundary observed
// the graceful-stop flag OR the gauntlet child exited BY SIGINT. The CLI
// consumes exactly this (never a bare signal-handler flag read) to decide
// whether a recorded stop may stamp the stopped verdict — a stop recorded
// after the run's genuine completion is late and the real verdict stands.
// One run per process, like activeGauntletChild below; reset at runScenario
// entry.
let runStopped = false;
export function runWasStopped(): boolean {
  return runStopped;
}

// Spawn the gauntlet CLI and await its exit, collecting stdout/stderr. async
// (not spawnSync) so the run-command SIGINT handler can fire while gauntlet runs
// — spawnSync would block the event loop and starve the handler. The live child
// is published via currentGauntletChild() for the duration.
function spawnGauntlet(a: InvokeGauntletArgs): Promise<GauntletExit> {
  return new Promise<GauntletExit>((resolvePromise, rejectPromise) => {
    const child = spawn(a.gauntletBin ?? 'gauntlet', buildGauntletArgv(a), {
      cwd: a.runDir,
      env: {
        ...a.envBase,
        QUORUM_AGENT_CWD: a.launchCwd,
        QUORUM_AGENT_HOME: a.runHomeDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeGauntletChild = child;
    let stderr = '';
    child.stdout?.on('data', () => {
      // Drain stdout so the pipe never fills and blocks the child; the runner
      // reads gauntlet's result from result.json, not its stdout.
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      activeGauntletChild = null;
      rejectPromise(err);
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      activeGauntletChild = null;
      // The graceful-stop evidence: death BY the signal, or the 128+SIGINT
      // convention a well-behaved child uses when it handles SIGINT and
      // exits itself (the mock's hang receiver does exactly this to prove
      // the forward landed).
      if (signal === 'SIGINT' || code === 130) {
        runStopped = true;
      }
      resolvePromise({ status: code, signal, stderr });
    });
  });
}

// The synthesized layer for a gauntlet that left no parseable result: status
// is always 'investigate' (-> composer indeterminate), and the layer records
// how gauntlet died so the verdict names the cause. A grader that cannot even
// start (an unroutable model id, a missing credential) exits before its
// results dir exists; without these facts the run reads as an agent that ran
// and left no transcript, when the agent was never launched.
function synthesizedGauntletLayer(exit: GauntletExit): GauntletLayer {
  const death =
    exit.signal !== null
      ? `was killed by ${exit.signal}`
      : `exited ${exit.status ?? 'unknown'}`;
  return {
    status: 'investigate',
    summary: `gauntlet ${death} without writing a result`,
    reasoning: gauntletErrorLine(exit.stderr),
    run_id: null,
  };
}

// The first non-empty stderr line of a gauntlet that died, as its error
// message. Gauntlet reports its own failures (even under --silent) as one
// JSON line, {"error":{"message":…,"code":…}}: that yields the message
// alone; anything else is the raw line, capped. Empty stderr yields ''.
function gauntletErrorLine(stderr: string): string {
  const line = firstStderrLine(stderr);
  if (line === undefined) {
    return '';
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
      const error: unknown = (parsed as { error: unknown }).error;
      if (typeof error === 'object' && error !== null && 'message' in error) {
        const message: unknown = (error as { message: unknown }).message;
        if (typeof message === 'string') {
          return message;
        }
      }
    }
  } catch {
    // Not gauntlet's error JSON: the raw line is the message.
  }
  return line.slice(0, 200);
}

// Spawn the gauntlet CLI, then derive the gauntlet layer from its run dir. The
// exit code never decides status — that always comes from result.json under
// gauntlet-agent/results/, falling back to a synthesized 'investigate' layer
// when no parseable result exists (a gauntlet that exited non-zero but wrote a
// valid result still yields that pass/fail; a non-zero exit with no/garbled
// result becomes investigate -> composer indeterminate, not a gauntlet-stage
// error). The synthesized layer carries the exit facts and gauntlet's error
// line as its summary/reasoning. The subprocess env is the caller's allowlist
// projection overlaid with only the quorum-owned launch-cwd/agent-home names.
// A spawn-level failure (gauntlet not on PATH) still rejects from
// spawnGauntlet and surfaces as an 'unknown'-stage crash.
export async function invokeGauntlet(
  a: InvokeGauntletArgs,
): Promise<InvokeGauntletResult> {
  const exit = await spawnGauntlet(a);
  const gauntlet =
    gauntletLayerFromRunDir(a.runDir) ?? synthesizedGauntletLayer(exit);
  return {
    gauntlet: {
      ...gauntlet,
      process_exit: { code: exit.status, signal: exit.signal },
    },
  };
}

export interface RunScenarioArgs {
  readonly scenarioDir: string;
  readonly codingAgent: string;
  readonly codingAgentsDir: string;
  readonly outRoot: string;
  readonly skeletonRoot?: string | undefined;
  readonly os?: string | undefined;
  // Credential name to use for this run. When undefined, the agent yaml's
  // default_credential is used. When neither is set, the run proceeds without
  // a credential (provision receives undefined).
  readonly credential?: string | undefined;
  // Gauntlet-Agent (grader) model override. When undefined, GRADER_MODEL.
  readonly graderModel?: string | undefined;
  // Harness effort level for the coding agent (arm-level in campaigns, or
  // `quorum run --effort`). Adapters deliver it; provenance records it.
  readonly effort?: EffortLevel | undefined;
  // Explicit credentials source path. When omitted, runScenario snapshots the
  // repository's canonical credentials.yaml (or an empty registry only when
  // that canonical default is absent).
  readonly credentialsPath?: string | undefined;
  // Only a user-supplied campaign source is subject to campaign label policy.
  // Canonical registries and immutable snapshots retain legacy unlabeled
  // credential support.
  readonly credentialsOrigin?:
    | 'external-campaign'
    | 'canonical-snapshot'
    | undefined;
  // Caller-supplied run-start stamp (ISO8601). When set, the verdict's
  // started_at uses it so a CLI SIGINT handler and the happy path agree.
  readonly startedAt?: string | undefined;
  // Fired once, right after the run dir is allocated, so a caller can learn the
  // dir before the long await (the SIGINT handler writes a stopped verdict here).
  readonly onRunDir?: ((runDir: string) => void) | undefined;
  // Fired after the selected credential is parsed from the registry that is
  // frozen into this run's snapshot. A CLI SIGINT handler can retain these
  // runner-derived labels without re-reading mutable source credentials.
  readonly onCredentialLabels?:
    | ((labels: Credential['labels']) => void)
    | undefined;
  // Test seam for the post-capture OpenRouter metadata request. Normal runs use
  // the platform fetch implementation; unit tests inject a hermetic response.
  readonly openRouterFetch?: typeof fetch | undefined;
  // Test seam for the atomic metadata sidecar write. Production uses the local
  // atomic writer; failures must remain capture-stage indeterminates.
  readonly openRouterAttestationWriter?:
    | ((runDir: string, attestation: OpenRouterAttestation) => void)
    | undefined;
  // The run's superpowers spec. Undefined = legacy ambient behavior;
  // {mode:'none'} = explicit suppression; {mode:'root'} = the threaded,
  // already-materialized root. Explicit modes never fall back to host env.
  readonly superpowers?: SuperpowersSpec | undefined;
  // The snapshot-local gauntlet wrapper. When present, the gauntlet spawn
  // seam and the gauntlet version probe execute it; when absent, both
  // resolve 'gauntlet' through PATH.
  readonly gauntletBin?: string | undefined;
  // D3 identity intake (R-SPN-4, Decision D-8): the campaign identity block
  // the spawner supplies at launch. Persisted at run-dir allocation and
  // stamped on every verdict/error/stopped path — before the first provider
  // token. Legacy runs leave it undefined.
  // Graceful-stop seam: checked at every phase boundary (before setup.sh,
  // before pre-checks, before the gauntlet launch, before post-checks). A
  // true return stops the run THERE — the next phase (and any provider
  // spend behind it) never runs, and the verdict is the runner's stopped
  // verdict. Undefined = no stop channel (library callers, tests).
  readonly shouldStop?: (() => boolean) | undefined;
  readonly campaign?: CampaignIdentity | undefined;
  /** Internal campaign-container home root. When present, the attempt home
   *  lives beside staging so publication can exclude it; ordinary runs keep
   *  their legacy run-dir-relative home. */
  readonly campaignAttemptDir?: string | undefined;
  /** Root for the check phases' sink. Campaign containers pass their
   *  exec-capable scratch because the attempt TMPDIR tmpfs is noexec, so
   *  binaries a check builds under it cannot run; ordinary runs use the OS
   *  tmpdir. */
  readonly checkScratchRoot?: string | undefined;
}

export interface RunScenarioResult {
  readonly runDir: string;
  readonly verdict: FinalVerdict;
}

function loadRunCredentials(
  explicitPath: string | undefined,
): Record<string, Credential> {
  const defaultPath = join(repoRoot(), 'credentials.yaml');
  const sourcePath = explicitPath ?? defaultPath;
  return loadCredentialsFile(sourcePath, {
    allowMissing: explicitPath === undefined,
  }).credentials;
}

// The economics block is opaque at the verdict layer (a record of unknowns);
// re-validate the structured block through that schema to cross into the field
// without a type assertion.
const OpaqueEconomicsSchema = z.record(z.unknown());

// setup.sh may override the agent's launch cwd by writing this sentinel into the
// workdir.
const LAUNCH_CWD_SENTINEL = '.quorum-launch-cwd';
const OPENROUTER_GENERATIONS_FILENAME = 'openrouter-generations.json';

// Build an indeterminate verdict directly (NOT via compose, whose error path
// prefixes "quorum error (stage): …") so every early/cascade short-circuit
// carries its exact final_reason. The verdict is identity-stamped + persisted by
// runScenario.
function writeIndeterminate(a: {
  finalReason: string;
  gauntlet?: GauntletLayer | null;
  checks?: readonly CheckRecord[];
  error?: RunError | null;
}): FinalVerdict {
  return {
    schema: 1,
    final: 'indeterminate',
    final_reason: a.finalReason,
    gauntlet: a.gauntlet ?? null,
    checks: a.checks ? [...a.checks] : [],
    error: a.error ?? null,
    economics: null,
  };
}

function writeOpenRouterAttestationAtomically(
  runDir: string,
  attestation: OpenRouterAttestation,
): void {
  const path = join(runDir, OPENROUTER_GENERATIONS_FILENAME);
  const temporary = join(
    runDir,
    `.${OPENROUTER_GENERATIONS_FILENAME}.${process.pid}.tmp`,
  );
  try {
    writeFileSync(temporary, `${JSON.stringify(attestation, null, 2)}\n`);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function capturedTrajectory(path: string): AtifTrajectory | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const trajectory = parsed as AtifTrajectory;
    return validateTrajectory(trajectory).ok ? trajectory : null;
  } catch {
    return null;
  }
}

function openRouterCaptureIndeterminate(
  gauntlet: GauntletLayer,
  preRecords: readonly CheckRecord[],
  message: string,
): FinalVerdict {
  return writeIndeterminate({
    finalReason: message,
    gauntlet,
    checks: preRecords,
    error: { stage: 'capture', message },
  });
}

// Render paths relative to the session-log dir for human-facing reasons.
function relToLogDir(logDir: string, paths: readonly string[]): string[] {
  return paths.map((p) => relative(logDir, p));
}

// Strict-capture dialects still defined by tool rows. Claude is handled below
// using explicit capture availability so a message-only refusal remains valid.
// Codex's unavailable case is the post-checks misplaced-rollout guard.
// Copilot's leak/session-state checks run first in
// copilotCascadeVerdict; its no-transcript/zero-row floor lives here (the
// copilot branch is guarded by source_logs, so it cannot cover the empty case).
const STRICT_CAPTURE_NAMES: Readonly<Record<string, string>> = {
  antigravity: 'Antigravity',
  copilot: 'Copilot',
  gemini: 'Gemini',
};

export interface CaptureCascadeArgs {
  readonly normalizer: string;
  readonly logDir: string;
  readonly logGlob: string;
  readonly snapshot: ReadonlySet<string>;
  readonly launchCwd: string;
  readonly captureResult: {
    readonly sourceLogs: readonly string[];
    readonly rowCount: number;
    readonly availability: CaptureAvailability;
    readonly errors: readonly CaptureError[];
  };
  readonly gauntlet: GauntletLayer;
  readonly preRecords: readonly CheckRecord[];
  readonly runDir: string;
}

// Per-normalizer strict-capture / diagnostic cascade. Returns a backend-specific
// indeterminate verdict when a strict backend produced no usable transcript, or
// null to proceed to post-checks. Each branch is independent of whether any
// deterministic check exists — that is the gap the generic captureEmpty path in
// composer.ts cannot cover.
export function captureCascadeVerdict(
  a: CaptureCascadeArgs,
): FinalVerdict | null {
  const { normalizer, captureResult, gauntlet, preRecords, logDir } = a;
  const { sourceLogs, rowCount, availability, errors } = captureResult;
  const indeterminate = (finalReason: string, error: RunError): FinalVerdict =>
    writeIndeterminate({
      finalReason,
      gauntlet,
      checks: preRecords,
      error,
    });

  if (normalizer === 'claude') {
    if (sourceLogs.length === 0) {
      return indeterminate(
        `no Claude transcript appeared under isolated ${logDir}; cannot evaluate this run`,
        { stage: 'capture', message: 'no Claude transcript captured' },
      );
    }
    if (availability === 'errored') {
      const details = errors.map(
        (error) =>
          `${relative(logDir, error.sourceLog)} (${error.stage}): ${error.message}`,
      );
      return indeterminate(
        `Claude transcript capture errored: ${details.join('; ')}`,
        { stage: 'capture', message: 'Claude transcript capture errored' },
      );
    }
    if (availability === 'unavailable') {
      const rel = relToLogDir(logDir, sourceLogs);
      return indeterminate(
        `Claude transcript(s) contained no meaningful message or tool evidence: ${rel.join(', ')}`,
        {
          stage: 'capture',
          message: 'Claude transcript evidence unavailable',
        },
      );
    }
    return null;
  }

  if (normalizer === 'pi') {
    if (sourceLogs.length === 0) {
      const misplaced = detectMisplacedPiSessions({
        logDir: a.logDir,
        logGlob: a.logGlob,
        snapshot: a.snapshot,
        launchCwd: a.launchCwd,
      });
      if (misplaced.length > 0) {
        const rel = relToLogDir(logDir, misplaced);
        return indeterminate(
          'QA agent launched Pi from the wrong cwd - likely skipped ' +
            '`cd $QUORUM_AGENT_CWD` in the Pi launcher. See ' +
            `${JSON.stringify(rel)} for the misplaced session(s).`,
          {
            stage: 'qa-agent-misconfigured',
            message: `misplaced Pi sessions: ${JSON.stringify(rel)}`,
          },
        );
      }
      const unusable = detectUnusablePiSessions({
        logDir: a.logDir,
        logGlob: a.logGlob,
        snapshot: a.snapshot,
      });
      if (unusable.length > 0) {
        const rel = relToLogDir(logDir, unusable);
        return indeterminate(
          `unusable Pi session header(s): ${rel.join(', ')}`,
          {
            stage: 'capture',
            message: `unusable Pi session headers: ${JSON.stringify(rel)}`,
          },
        );
      }
      return indeterminate(
        `no Pi session appeared under isolated ${logDir}; cannot evaluate this run`,
        { stage: 'capture', message: 'no Pi session captured' },
      );
    }
    if (rowCount === 0) {
      const rel = relToLogDir(logDir, sourceLogs);
      return indeterminate(
        `Pi session(s) normalized to zero tool-call rows: ${rel.join(', ')}`,
        { stage: 'capture', message: 'Pi capture normalized to zero rows' },
      );
    }
  }

  if (normalizer === 'opencode') {
    if (sourceLogs.length === 0) {
      return indeterminate(
        `no OpenCode session export appeared under isolated ${logDir}; cannot evaluate this run`,
        { stage: 'capture', message: 'no OpenCode session export captured' },
      );
    }
    if (rowCount === 0) {
      const rel = relToLogDir(logDir, sourceLogs);
      return indeterminate(
        `OpenCode export(s) normalized to zero tool-call rows: ${rel.join(', ')}`,
        {
          stage: 'capture',
          message: 'OpenCode capture normalized to zero rows',
        },
      );
    }
  }

  const strictName = STRICT_CAPTURE_NAMES[normalizer];
  if (strictName !== undefined) {
    if (sourceLogs.length === 0) {
      return indeterminate(
        `no ${strictName} transcript appeared under isolated ${logDir}; cannot evaluate this run`,
        { stage: 'capture', message: `no ${strictName} transcript captured` },
      );
    }
    if (rowCount === 0) {
      const rel = relToLogDir(logDir, sourceLogs);
      return indeterminate(
        `${strictName} transcript(s) normalized to zero tool-call rows: ${rel.join(', ')}`,
        {
          stage: 'capture',
          message: `${strictName} capture normalized to zero rows`,
        },
      );
    }
  }

  if (normalizer === 'kimi') {
    if (sourceLogs.length === 0) {
      const unmatched = diagnoseKimiUnmatchedLogs({
        logDir: a.logDir,
        logGlob: a.logGlob,
        snapshot: a.snapshot,
        launchCwd: a.launchCwd,
      });
      if (unmatched !== null) {
        const rel = relToLogDir(logDir, unmatched.paths);
        if (unmatched.stage === 'qa-agent-misconfigured') {
          return indeterminate(
            'Kimi wrote wire logs, but none matched the launch cwd; ' +
              'the QA agent likely bypassed the generated launcher',
            {
              stage: 'qa-agent-misconfigured',
              message: `Kimi wire logs did not match launch cwd: ${JSON.stringify(rel)}`,
            },
          );
        }
        return indeterminate(
          'Kimi wrote wire logs, but session_index.jsonl did not ' +
            'map them to the launch cwd; cannot evaluate this run',
          {
            stage: 'capture',
            message: `Kimi wire logs were not indexed/mappable to launch cwd: ${JSON.stringify(rel)}`,
          },
        );
      }
      return indeterminate(
        `no Kimi wire.jsonl appeared under isolated ${logDir}; cannot evaluate this run`,
        { stage: 'capture', message: 'no Kimi wire.jsonl captured' },
      );
    }
    if (rowCount === 0) {
      const rel = relToLogDir(logDir, sourceLogs);
      return indeterminate(
        `Kimi wire log(s) normalized to zero tool-call rows: ${rel.join(', ')}`,
        { stage: 'capture', message: 'Kimi capture normalized to zero rows' },
      );
    }
    if (!kimiLogsHaveSuperpowersSessionStart(sourceLogs)) {
      return indeterminate(
        'Kimi raw wire log lacks Superpowers plugin_session_start',
        {
          stage: 'capture',
          message:
            'missing plugin_session_start plugin=superpowers skill=using-superpowers',
        },
      );
    }
  }

  return null;
}

export interface CodexMisplacedArgs {
  readonly captureAvailability: CaptureAvailability;
  readonly normalizer: string;
  readonly logDir: string;
  readonly logGlob: string;
  readonly snapshot: ReadonlySet<string>;
  readonly runDir: string;
  readonly launchCwd: string;
}

// Codex unavailable-capture qa-agent-misconfigured short-circuit, run AFTER
// post-checks. Unavailable evidence plus a codex rollout sitting under run_dir but
// launched in a subdir other than launch_cwd means the QA agent skipped
// `cd $QUORUM_AGENT_CWD`. Surfaced as its own stage so downstream trace checks
// (all "never called") don't bury the cause.
export function codexMisplacedVerdict(
  a: CodexMisplacedArgs,
): FinalVerdict | null {
  if (a.captureAvailability === 'available' || a.normalizer !== 'codex') {
    return null;
  }
  const misplaced = detectMisplacedCodexRollouts({
    logDir: a.logDir,
    logGlob: a.logGlob,
    snapshot: a.snapshot,
    runDir: a.runDir,
    launchCwd: a.launchCwd,
  });
  if (misplaced.length === 0) {
    return null;
  }
  const rel = relToLogDir(a.logDir, misplaced);
  return writeIndeterminate({
    finalReason:
      'QA agent launched codex from the wrong cwd — likely skipped ' +
      '`cd $QUORUM_AGENT_CWD` in the codex HOWTO. See ' +
      `${JSON.stringify(rel)} for the misplaced rollout(s).`,
    error: {
      stage: 'qa-agent-misconfigured',
      message: `misplaced codex rollouts: ${JSON.stringify(rel)}`,
    },
  });
}

export interface PostCaptureFailureArgs extends CodexMisplacedArgs {
  readonly gauntlet: GauntletLayer;
  readonly checks: readonly CheckRecord[];
  readonly captureEmpty: boolean;
  readonly expected: CheckManifest | null;
  readonly post: RunPhaseResult;
}

// Resolve capture attribution before the generic check-crash verdict. An
// unavailable transcript makes trace checks crash deliberately, but a misplaced
// Codex rollout is the earlier and more useful cause of that unavailable input.
export function postCaptureFailureVerdict(
  a: PostCaptureFailureArgs,
): FinalVerdict | null {
  const misplaced = codexMisplacedVerdict(a);
  if (misplaced !== null) {
    return { ...misplaced, gauntlet: a.gauntlet, checks: [...a.checks] };
  }
  if (a.post.exitCode === 0) {
    return null;
  }
  return compose({
    gauntlet: a.gauntlet,
    checks: [...a.checks],
    captureEmpty: a.captureEmpty,
    error: {
      stage: 'checks',
      message: `post-checks crashed (exit ${a.post.exitCode})${crashHint(a.post.stderr)}`,
    },
    expected: a.expected,
  });
}

// Render a path relative to `base` when it is under it, else the absolute path.
function relIfUnder(base: string, path: string): string {
  const rel = relative(base, path);
  return rel.startsWith('..') ? path : rel;
}

export interface CopilotCascadeArgs {
  readonly runDir: string;
  readonly sessionLogDir: string;
  readonly expectedEventsLog: string;
  readonly envFile: string;
  readonly secretValues: readonly string[];
  readonly sourceLogs: readonly string[];
  readonly gauntlet: GauntletLayer;
  readonly preRecords: readonly CheckRecord[];
}

// Copilot post-capture branch. In order: (1) a secret-leak scan over the whole
// run dir (skipping the env file that legitimately holds the secret) ->
// indeterminate naming the leaking artifacts; (2) the expected session-state
// events.jsonl must be among the captured source logs; (3) no UNEXPECTED
// session-state logs may appear. Returns null to proceed when the run is clean.
export function copilotCascadeVerdict(
  a: CopilotCascadeArgs,
): FinalVerdict | null {
  const resolveP = (p: string): string => resolve(p);
  const indeterminate = (finalReason: string, error: RunError): FinalVerdict =>
    writeIndeterminate({
      finalReason,
      gauntlet: a.gauntlet,
      checks: a.preRecords,
      error,
    });

  const leaks = scanCopilotSecretLeaks(a.runDir, a.secretValues, [a.envFile]);
  if (leaks.length > 0) {
    const rel = leaks.map((p) => relIfUnder(a.runDir, p));
    return indeterminate(
      `Copilot secret value appeared in non-secret run artifact: ${rel.join(', ')}`,
      {
        stage: 'capture',
        message: 'Copilot secret value leaked into run artifact',
      },
    );
  }

  const expectedResolved = resolveP(a.expectedEventsLog);
  const sourceResolved = a.sourceLogs.map(resolveP);
  if (a.sourceLogs.length > 0 && !sourceResolved.includes(expectedResolved)) {
    return indeterminate(
      `expected Copilot session-state log did not appear: ${a.expectedEventsLog}`,
      {
        stage: 'capture',
        message: 'expected Copilot session-state log missing',
      },
    );
  }

  const unexpected = a.sourceLogs.filter(
    (p) => resolveP(p) !== expectedResolved,
  );
  if (unexpected.length > 0) {
    const rel = unexpected.map((p) => relIfUnder(a.sessionLogDir, p));
    return indeterminate(
      `unexpected Copilot session-state log(s) appeared: ${rel.join(', ')}`,
      {
        stage: 'capture',
        message: 'unexpected Copilot session-state log captured',
      },
    );
  }

  return null;
}

// Secret temp dirs an agent's provisioning created OUTSIDE the run artifact
// root, to be reaped after the run (currently only kimi populates this). kimi
// writes a mode-0600 runtime env file into a run-scoped mkdtemp kept out of the
// run root so capture never snapshots it; the dir to reap is the env file's
// parent. Derived from the provision env map ($KIMI_ENV_FILE) rather than
// threading a runtime record back through provision().
export function runtimeCleanupDirs(
  extraEnv: Readonly<Record<string, string>>,
): string[] {
  const kimiEnvFile = extraEnv['KIMI_ENV_FILE'];
  return kimiEnvFile === undefined ? [] : [dirname(kimiEnvFile)];
}

// The kimi launch-agent substitutions, derived from KimiAgent.provision's extra
// -env map ($KIMI_ENV_FILE / $KIMI_BINARY). The kimi-context launcher sources
// "$KIMI_ENV_FILE" (already double-quoted in the script, so the value stays raw)
// and execs $KIMI_BINARY unquoted under `set -u`, so the binary value is
// pre-quoted here. Both are required: a kimi run reaching context setup without
// them is a setup-stage invariant failure — without it the launcher would carry
// unresolved placeholders and abort under `set -u`.
export function kimiLaunchSubstitutions(
  extraEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const envFile = extraEnv['KIMI_ENV_FILE'];
  const binary = extraEnv['KIMI_BINARY'];
  if (envFile === undefined) {
    throw new RunnerError(
      'kimi provisioning missing KIMI_ENV_FILE before context setup',
      'setup',
    );
  }
  if (binary === undefined) {
    throw new RunnerError(
      'kimi provisioning missing KIMI_BINARY before context setup',
      'setup',
    );
  }
  return {
    $KIMI_ENV_FILE: envFile,
    $KIMI_BINARY: shellSingleQuote(binary),
  };
}

// The dsh launch-agent substitution, derived from DshAgent.provision's extra-env
// map ($DSH_BINARY). The dsh-context launcher execs $DSH_BINARY unquoted under
// `set -u`, so the value is pre-quoted here. Required: a dsh run reaching context
// setup without it is a setup-stage invariant failure — without it the launcher
// would carry an unresolved placeholder and abort under `set -u`.
export function dshLaunchSubstitutions(
  extraEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const binary = extraEnv['DSH_BINARY'];
  if (binary === undefined) {
    throw new RunnerError(
      'dsh provisioning missing DSH_BINARY before context setup',
      'setup',
    );
  }
  return { $DSH_BINARY: shellSingleQuote(binary) };
}

// Per-run throwaway $HOME for the coding agent under test (spec
// docs/superpowers/specs/2026-06-15-per-run-home-isolation.md). Every coding
// agent runs with HOME and the XDG base dirs pinned under <runDir>/home so it
// cannot read or write the operator's real ~/.gemini, ~/.codex, ~/.claude,
// ~/.config, ~/.cache, or XDG dirs. $QUORUM_HOME_ENV is the pre-quoted
// `env`-line fragment each launcher splices into its `exec env …` line; it works
// in both the quoted-VAR launcher style (claude/pi) and the unquoted-$VAR_SH
// style (gemini) because every value is single-quoted here. Quorum's OWN
// credential reads stay anchored to the REAL home: Bun's os.homedir() snapshots
// $HOME at startup and ignores this per-subprocess pin (never setProcessEnv).
export function homeEnvSubstitutions(
  runHomeDir: string,
): Record<string, string> {
  const fragment = Object.entries(xdgHomeEnv(runHomeDir))
    .map(([k, v]) => `${k}=${shellSingleQuote(v)}`)
    .join(' ');
  return {
    $QUORUM_AGENT_HOME: runHomeDir,
    $QUORUM_AGENT_HOME_SH: shellSingleQuote(runHomeDir),
    $QUORUM_HOME_ENV: fragment,
  };
}

/** The populateContextDir substitution map — its mode-independent base (the
 *  runner adds the per-family env-file/model keys at the call site). A pure
 *  exported function so the superpowers spec threading is unit-testable.
 *  `family` is `config.runtime_family ?? config.name`. */
export function buildContextSubstitutions(args: {
  readonly launchCwd: string;
  readonly launchAgentPath: string;
  readonly runHomeDir: string;
  readonly family: string;
  readonly superpowers?: SuperpowersSpec | undefined;
}): Record<string, string> {
  const spec = args.superpowers;
  const substitutions: Record<string, string> = {
    $QUORUM_AGENT_CWD: args.launchCwd,
    $QUORUM_AGENT_CWD_SH: shellSingleQuote(args.launchCwd),
    // The structured launcher placeholder the claude/serf/pi templates splice
    // (a flags splice, unquoted): root → the family flags pointing at the
    // threaded root; none → elided; undefined → the ambient expansion
    // (byte-identical legacy behavior, including the empty-flags form when
    // ambient is unset).
    $SUPERPOWERS_PLUGIN_ARGS: superpowersPluginArgs(args.family, spec),
    $QUORUM_LAUNCH_AGENT: args.launchAgentPath,
    $QUORUM_LAUNCH_AGENT_SH: shellSingleQuote(args.launchAgentPath),
    // Throwaway-$HOME isolation for the coding agent (always on). Each launcher
    // splices $QUORUM_HOME_ENV into its `exec env …` line.
    ...homeEnvSubstitutions(args.runHomeDir),
  };
  // $SUPERPOWERS_ROOT: absent under none mode (a surviving raw reference
  // there is an instrument bug — the fail-loud forbiddenPlaceholders rule
  // catches it); the threaded root under root mode; the ambient root under
  // legacy, empty when ambient is unset.
  if (spec?.mode === 'root') {
    substitutions['$SUPERPOWERS_ROOT'] = spec.root;
  } else if (spec === undefined) {
    substitutions['$SUPERPOWERS_ROOT'] = getEnv('SUPERPOWERS_ROOT') ?? '';
  }
  return substitutions;
}

// Reap the agent runtime's secret temp dirs. Each dir is removed recursively; an
// already-absent dir is fine, but any other removal failure — or a path that
// survives removal —
// is a setup-stage RunnerError so a leaked secret dir fails the run (mapped to
// indeterminate by runScenario) rather than silently persisting on disk.
export function cleanupAgentRuntime(cleanupDirs: readonly string[]): void {
  for (const dir of cleanupDirs) {
    try {
      rmSync(dir, { recursive: true });
    } catch (e: unknown) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
        continue;
      }
      const detail = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      throw new RunnerError(
        `agent runtime cleanup failed for ${dir}: ${detail}`,
        'setup',
      );
    }
  }
  const leftovers = cleanupDirs.filter((dir) => existsSync(dir));
  if (leftovers.length > 0) {
    throw new RunnerError(
      `agent runtime cleanup failed; path remains: ${leftovers.join(', ')}`,
      'setup',
    );
  }
}

/** Decision D-8: persisted at run-dir allocation, atomic (tmp + rename), at
 *  the same seam as the run_allocated: emission. Recovery reads a run dir's
 *  identity without trusting the dispatcher's memory (R-RCV-3). */
function persistCampaignIdentity(
  runDir: string,
  identity: CampaignIdentity,
): void {
  const tmp = join(runDir, `.campaign-identity-${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(identity, null, 2)}\n`);
  renameSync(tmp, join(runDir, 'campaign-identity.json'));
}

// Run one scenario end to end. A user-supplied external campaign is validated
// before allocation; after that preflight, the runner always allocates a run
// dir and writes verdict.json, mapping thrown invariants to indeterminate.
export async function runScenario(
  a: RunScenarioArgs,
): Promise<RunScenarioResult> {
  // Loud-at-start rejections: an explicit superpowers mode is a contract that
  // the run's provenance is exact. The REV override (the container path's
  // host-resolved rev) would stamp a rev the run never used, and the Windows
  // guest path stages no superpowers content — explicit modes are linux-only.
  // Both fire before any side effect — no run dir is allocated for an
  // invalid combination.
  if (a.superpowers !== undefined && getEnv('QUORUM_SUPERPOWERS_REV')) {
    throw new RunnerError(
      'QUORUM_SUPERPOWERS_REV is set while an explicit superpowers mode is active — it would stamp a rev the run never used',
      'setup',
    );
  }
  if (a.superpowers !== undefined && (a.os ?? 'linux') !== 'linux') {
    throw new RunnerError(
      'explicit superpowers modes are not supported with --os windows (mixed-state rejection)',
      'setup',
    );
  }
  runStopped = false;
  // Resolve the credential name FIRST: explicit arg wins, else agent yaml
  // default_credential. The external-campaign assertion scopes to this
  // selection (a run resolves exactly one credential from the file).
  const credentialName = resolveCredentialNameForAgent(
    a.codingAgentsDir,
    a.codingAgent,
    a.credential,
  );
  const campaignCredentials =
    a.credentialsOrigin === 'external-campaign'
      ? loadRunCredentials(a.credentialsPath)
      : undefined;
  if (campaignCredentials !== undefined) {
    assertCampaignCredentials(campaignCredentials, credentialName);
  }
  const scenario = scenarioName(a.scenarioDir);
  const runDir = allocateRunDir(
    a.outRoot,
    scenario,
    a.codingAgent,
    credentialName ?? 'none',
    a.os ?? 'linux',
  );
  // Fire onRunDir right after allocation so a caller (the CLI SIGINT handler)
  // learns the run dir before the long await — it needs it to write a stopped
  // verdict if the run is interrupted mid-flight.
  a.onRunDir?.(runDir);
  if (a.campaign !== undefined) {
    persistCampaignIdentity(runDir, a.campaign);
  }
  // startedAt: caller-supplied stamp wins so the handler and the happy path
  // agree on the same value; else stamp it here.
  const startedAt = a.startedAt ?? new Date().toISOString();
  const identity: RunIdentity = {
    scenario,
    agent: a.codingAgent,
    credential: credentialName ?? 'none',
    os: a.os ?? 'linux',
  };
  let verdict: FinalVerdict;
  let selectedCredentialLabels: Credential['labels'];
  // Memo for the run's ONE expected-check manifest read. The runner body
  // performs that single load; this catch composes error verdicts from the
  // cached outcome instead of re-reading the file — a parse failure must not
  // be attempted twice, and error composition must observe the same on-disk
  // bytes the run did. Stays null when a run fails before reaching the load
  // (early guards); it is never read late.
  const expectedChecksCache: ExpectedChecksCache = { manifest: null };
  const runAgentCache: RunAgentConfigCache = {
    config: null,
    resolvedBinary: null,
  };
  try {
    // Freeze the parsed credentials before selecting the named credential. This
    // makes direct runs reproducible and ensures later runner code never
    // re-reads a campaign source that an operator could edit mid-run.
    const credentials =
      campaignCredentials ?? loadRunCredentials(a.credentialsPath);
    selectedCredentialLabels =
      credentialName === undefined
        ? undefined
        : credentials[credentialName]?.labels;
    a.onCredentialLabels?.(selectedCredentialLabels);
    const snapshotPath = writeCredentialsSnapshot({
      credentials,
      destination: join(runDir, 'credentials.snapshot.yaml'),
    });
    verdict = await runInner(
      { ...a, credential: credentialName, credentialsPath: snapshotPath },
      runDir,
      identity,
      credentials,
      expectedChecksCache,
      runAgentCache,
    );
  } catch (err: unknown) {
    if (err instanceof RunStoppedError) {
      // A phase boundary observed the stop: the run actually stopped —
      // stopped verdict with the full run identity, like the CLI handler's.
      runStopped = true;
      verdict = buildStoppedVerdict({
        scenario,
        codingAgent: a.codingAgent,
        startedAt,
        ...(credentialName !== undefined ? { credential: credentialName } : {}),
        ...(selectedCredentialLabels !== undefined
          ? { labels: selectedCredentialLabels }
          : {}),
        ...(a.campaign !== undefined ? { campaign: a.campaign } : {}),
      });
    } else {
      const stage = errorStage(err);
      const message = err instanceof Error ? err.message : String(err);
      verdict = compose({
        gauntlet: null,
        checks: [],
        captureEmpty: false,
        error: { stage, message },
        // The cached outcome of the run's single manifest load — reused, never
        // re-read (the load's own failure is the error being composed here).
        // Inert anyway: compose short-circuits on `error` before `expected`.
        expected: expectedChecksCache.manifest,
      });
    }
    if (existsSync(join(runDir, 'gauntlet-roles.json'))) {
      const economics = await safeBuildRunEconomics(runDir);
      verdict = {
        ...verdict,
        economics:
          economics === null ? null : OpaqueEconomicsSchema.parse(economics),
      };
    }
  }
  const persistedConversation = readConversationRecord(runDir);
  if (persistedConversation !== null)
    verdict = { ...verdict, conversation: persistedConversation };
  if (verdict.error?.stage === 'stopped') runStopped = true;
  // Best-effort provenance stamp (PRI-2494). F13 micro corrective round 2:
  // compute the runnability decision FIRST, and NEVER reload the agent
  // config post-run — loadAgentConfig is side-effectful (pin_cli_version
  // enforcement spawns `<binary> --version` with the AMBIENT env), so the old
  // provenance-time reload re-invoked the agent binary after a setup failure
  // (where its result was discarded anyway: agent_cli_version composes null)
  // while handing that child the operator's HOME/provider/AWS bundle. The
  // binary now comes from the config the run itself already loaded (threaded
  // via runAgentCache); a null cache (config loading itself failed) skips
  // agent provenance entirely.
  const agentRunnable = verdict.error?.stage !== 'setup';
  const provenanceRunHome =
    a.campaignAttemptDir === undefined
      ? join(runDir, 'home')
      : join(a.campaignAttemptDir, 'home');
  mkdirSync(provenanceRunHome, { recursive: true });
  const provenance = collectProvenance({
    repoRoot: repoRoot(),
    agentBinary: agentRunnable
      ? (runAgentCache.resolvedBinary ?? runAgentCache.config?.binary ?? null)
      : null,
    runHomeDir: provenanceRunHome,
    superpowers: a.superpowers,
    gauntletBinary: a.gauntletBin,
  });
  const identified: FinalVerdict = {
    ...verdict,
    scenario,
    coding_agent: a.codingAgent,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    credential: credentialName ?? 'none',
    os: a.os ?? 'linux',
    ...(selectedCredentialLabels !== undefined
      ? { labels: selectedCredentialLabels }
      : {}),
    provenance: { ...provenance, effort: a.effort ?? null },
    ...(a.campaign !== undefined ? { campaign: a.campaign } : {}),
  };
  writeFileSync(
    join(runDir, 'verdict.json'),
    `${JSON.stringify(identified, null, 2)}\n`,
  );
  if (a.campaign !== undefined) {
    pruneDependencyTrees(join(runDir, 'coding-agent-workdir'));
    writeAttemptManifest(runDir, a.campaign);
  }
  return { runDir, verdict: identified };
}

// Trailing path segment of a scenario dir (its name), guarded against a
// trailing slash.
function scenarioName(scenarioDir: string): string {
  const parts = scenarioDir.split('/').filter(Boolean);
  const last = parts[parts.length - 1];
  if (last === undefined) {
    throw new RunnerError(`empty scenario dir: ${scenarioDir}`, 'setup');
  }
  return last;
}

// First non-empty stderr line of a crashed check phase, as a ": …" suffix for
// the final_reason (e.g. bash's "file-exsts: command not found"). Empty stderr
// contributes nothing.
function crashHint(stderr: string): string {
  const line = firstStderrLine(stderr);
  return line ? `: ${line.slice(0, 200)}` : '';
}

// The first non-empty (trimmed) line of a subprocess's stderr, or undefined
// when there is none.
function firstStderrLine(stderr: string): string | undefined {
  return stderr
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
}

// Map a caught value to its error stage without assertions or non-null: a staged
// RunnerError carries its own, a SetupError is setup, anything else is unknown.
function errorStage(err: unknown): RunErrorStage {
  if (err instanceof RunnerError) {
    return err.stage;
  }
  if (
    err instanceof SetupError ||
    err instanceof ProvisionError ||
    err instanceof CodingAgentConfigError
  ) {
    return 'setup';
  }
  return 'unknown';
}

// Shared state for the run's single expected-check manifest load: created in
// runScenario, filled once by the runner body, consumed by runScenario's
// catch. `manifest` is the parsed value on success (null for an absent file =
// legacy composition) and stays null when the load threw — the staged parse
// error itself travels as the exception, so nothing re-reads the file.
interface ExpectedChecksCache {
  manifest: CheckManifest | null;
}

// Shared state carrying the agent config the run itself loaded (F13 micro
// corrective round 2): created in runScenario, filled once by the runner body
// right after its single loadAgentConfig succeeds, consumed by the post-run
// provenance stamp. Stays null when loading failed (unknown agent, broken
// yaml, pin mismatch, missing required env) — the stamp then skips agent
// provenance rather than triggering ANOTHER load. loadAgentConfig is
// side-effectful (pin_cli_version enforcement spawns `<binary> --version`
// with the ambient env), so it must never run post-run just to recover the
// binary name.
interface RunAgentConfigCache {
  config: AgentConfig | null;
  // The absolute binary path an adapter resolved at provision time, when it
  // resolves one (dsh's DSH_BINARY override / PATH lookup). The provenance
  // version probe prefers it over the YAML's bare `binary` name. Null for every
  // adapter that launches the YAML name directly.
  resolvedBinary: string | null;
}

// The context dir an agent installs into <runDir>/gauntlet-agent/context/.
// Linux returns the runtime_family (or name); non-linux returns
// `${runtime_family ?? name}-${os}` (e.g. claude-windows for os=windows).
export function contextDirName(
  cfg: {
    name: string;
    runtime_family?: string | undefined;
  },
  os = 'linux',
): string {
  return os === 'linux'
    ? (cfg.runtime_family ?? cfg.name)
    : `${cfg.runtime_family ?? cfg.name}-${os}`;
}

// Claude-family binary PATH preflight: a claude run whose CLI is not installed
// fails fast at setup, not deep in the gauntlet drive. Other families are
// launched by gauntlet's own resolution, so this is claude-only. PATH is read
// through the sanctioned env snapshot, never process.env directly.
function preflightCodingAgentBinary(
  cfg: {
    runtime_family?: string | undefined;
    name: string;
    binary: string;
  },
  os: string,
): void {
  const family = cfg.runtime_family ?? cfg.name;
  // A non-linux (e.g. Windows) agent runs claude on the GUEST, not the Linux
  // host, so the host-PATH preflight does not apply.
  if (os !== 'linux') {
    return;
  }
  if (family !== 'claude') {
    return;
  }
  const path = envSnapshot()['PATH'] ?? '';
  if (Bun.which(cfg.binary, { PATH: path }) === null) {
    throw new RunnerError(
      `Claude Code is not on PATH: '${cfg.binary}'`,
      'setup',
    );
  }
}

// Resolve the agent launch cwd from the workdir's .quorum-launch-cwd sentinel.
// No sentinel -> the workdir. A sentinel whose named path does not exist is a
// runner error, so a stale/typo sentinel fails up front rather than launching
// gauntlet from a missing dir.
function resolveLaunchCwd(workdir: string): string {
  const sentinel = join(workdir, LAUNCH_CWD_SENTINEL);
  if (!existsSync(sentinel)) {
    return workdir;
  }
  const resolved = readFileSync(sentinel, 'utf8').trim();
  if (!existsSync(resolved)) {
    throw new RunnerError(
      `setup.sh wrote ${LAUNCH_CWD_SENTINEL}=${resolved} but that path doesn't exist`,
      'setup',
    );
  }
  return resolved;
}

// Thin wrapper guaranteeing agent-runtime teardown on EVERY exit path of the
// run body — normal return, early indeterminate return, or throw. cleanupDirs
// starts empty and is populated by the body right after provisioning, so a crash
// before provisioning reaps nothing and a crash after still reaps the secret dir.
/** Phase-boundary stop check: the flag first; then ONE true event-loop turn
 * (setImmediate) so a SIGINT that arrived while the loop was blocked —
 * setup.sh and the check phases run through spawnSync — is delivered to the
 * caller's handler BEFORE the next phase proceeds. The run stops on the
 * flag, never on a race with signal delivery. */
async function stopRequested(a: RunScenarioArgs): Promise<boolean> {
  if (a.shouldStop === undefined) return false;
  if (a.shouldStop() === true) return true;
  await new Promise<void>((resolve) => setImmediate(resolve));
  return a.shouldStop() === true;
}

async function runInner(
  a: RunScenarioArgs,
  runDir: string,
  identity: RunIdentity,
  credentials: Record<string, Credential>,
  expectedChecksCache: ExpectedChecksCache,
  runAgentCache: RunAgentConfigCache,
): Promise<FinalVerdict> {
  const cleanupDirs: string[] = [];
  const os = a.os ?? 'linux';
  // Reject the unsupported mode before entering remote-runtime teardown.
  // A conversation preflight must not SSH to an unprovisioned Windows host.
  const story = join(a.scenarioDir, 'story.md');
  if (
    os !== 'linux' &&
    existsSync(story) &&
    readQuorumMode(story) === 'conversation'
  ) {
    throw new RunnerError(
      'conversation mode supports only Linux Claude, Codex, and Pi',
      'setup',
    );
  }
  try {
    return await runInnerBody(
      a,
      runDir,
      cleanupDirs,
      identity,
      credentials,
      expectedChecksCache,
      runAgentCache,
    );
  } finally {
    cleanupAgentRuntime(cleanupDirs);
    // Windows runtime: best-effort removal of the per-run guest directory.
    // Teardown failure must NOT mask the verdict — the try/catch is intentional.
    if (os !== 'linux') {
      try {
        const osTarget = loadOsTarget(join(repoRoot(), 'os-targets'), os);
        if (osTarget.remote !== undefined) {
          new WindowsHost(osTarget.remote, defaultCommandRunner).ssh(
            `powershell -NoProfile -Command "Remove-Item -Recurse -Force '${osTarget.remote.win_run_root}\\${basename(runDir)}' -ErrorAction SilentlyContinue"`,
          );
        }
      } catch {
        // Swallow — teardown failure must not mask the verdict.
      }
    }
  }
}

async function runInnerBody(
  a: RunScenarioArgs,
  runDir: string,
  cleanupDirs: string[],
  identity: RunIdentity,
  credentials: Record<string, Credential>,
  expectedChecksCache: ExpectedChecksCache,
  runAgentCache: RunAgentConfigCache,
): Promise<FinalVerdict> {
  writePhase(runDir, 'setup', identity);
  const os = a.os ?? 'linux';
  // Early guards run BEFORE any side effect (workdir creation, provisioning,
  // setup.sh, gauntlet).

  // 1. Unknown coding-agent: a missing yaml gets a clean runner error rather
  //    than a leaked raw ENOENT from loadAgentConfig's readFileSync.
  const codingAgentPath = join(a.codingAgentsDir, `${a.codingAgent}.yaml`);
  if (!existsSync(codingAgentPath)) {
    throw new RunnerError(
      `unknown coding-agent '${a.codingAgent}': no ${codingAgentPath}`,
      'setup',
    );
  }
  const cfg = loadAgentConfig(a.codingAgentsDir, a.codingAgent, {
    // The run's effective environment for the required_env preflight: an
    // explicit root spec satisfies SUPERPOWERS_ROOT with the threaded root
    // (never the host env — explicit modes do not fall back); none mode
    // suppresses the key; an undefined spec keeps the ambient (legacy) read.
    env: (key) => {
      if (key === 'SUPERPOWERS_ROOT' && a.superpowers?.mode === 'root') {
        return a.superpowers.root;
      }
      return getEnv(key);
    },
    ...(a.superpowers?.mode === 'none'
      ? { suppressRequired: ['SUPERPOWERS_ROOT'] }
      : {}),
  });
  // The run's ONE loaded config, cached for the post-run provenance stamp
  // (F13 micro corrective round 2): the stamp reads the binary from here and
  // never reloads — loadAgentConfig's pin enforcement spawns `<binary>
  // --version` with the ambient env, which must not run post-failure.
  runAgentCache.config = cfg;

  // Credential resolution uses the parsed object that was frozen into this run
  // directory before any setup. Missing credential name means no credential;
  // a named credential absent from that immutable snapshot is a hard error.
  let resolvedCredential: Credential | undefined;
  if (a.credential !== undefined && a.credential !== '') {
    const cred = credentials[a.credential];
    if (cred === undefined) {
      throw new CodingAgentConfigError(
        `credential '${a.credential}' not found in ${a.credentialsPath}`,
      );
    }
    resolvedCredential = cred;
  }

  const osTarget = loadOsTarget(join(repoRoot(), 'os-targets'), os);
  // loadOsTarget guarantees remote is defined for any non-linux os target;
  // extract it to a typed const so downstream hooks can use it without `!`.
  const remoteConfig = osTarget.remote;
  if (!cfg.os_support.includes(os)) {
    throw new RunnerError(
      `coding-agent '${a.codingAgent}' does not support os '${os}'; supported: ${cfg.os_support.join(', ')}`,
      'setup',
    );
  }

  // 2. story.md is required (gauntlet needs it); a missing file is a clean
  //    setup error, not a deferred ENOENT from readQuorumMaxTime.
  const storyPath = join(a.scenarioDir, 'story.md');
  if (!existsSync(storyPath)) {
    throw new RunnerError(`${a.scenarioDir}: story.md missing`, 'setup');
  }

  // 3. Per-scenario duration override (StoryMetaError -> setup runner error).
  let storyMaxTime: string | null;
  let assessmentBudget: AssessmentBudget | null;
  let conversationNormalizer: 'claude' | 'codex' | 'pi' | 'dsh' | null = null;
  try {
    storyMaxTime = readQuorumMaxTime(storyPath);
    assessmentBudget = assessmentBudgetFromStory(
      readFileSync(storyPath, 'utf8'),
    );
    if (readQuorumMode(storyPath) === 'conversation') {
      if (
        os !== 'linux' ||
        !['claude', 'codex', 'pi', 'dsh'].includes(
          cfg.runtime_family ?? cfg.name,
        ) ||
        (cfg.normalizer !== 'claude' &&
          cfg.normalizer !== 'codex' &&
          cfg.normalizer !== 'pi' &&
          cfg.normalizer !== 'dsh')
      ) {
        throw new RunnerError(
          'conversation mode supports only Linux Claude, Codex, Pi, and DSH',
          'setup',
        );
      }
      conversationNormalizer = cfg.normalizer;
    }
  } catch (e: unknown) {
    throw new RunnerError(e instanceof Error ? e.message : String(e), 'setup');
  }
  const maxTime = storyMaxTime ?? cfg.max_time ?? undefined;

  // 4. checks.sh is REQUIRED. If absent, short-circuit to a setup indeterminate
  //    BEFORE provisioning or the (costly) agent run.
  const checksSh = join(a.scenarioDir, 'checks.sh');
  if (!existsSync(checksSh)) {
    return writeIndeterminate({
      finalReason: 'scenario missing checks.sh',
      error: { stage: 'setup', message: 'checks.sh not found' },
    });
  }

  // Expected-check manifest: THE run's single read, memoized into
  // expectedChecksCache so every later compose site — including
  // runScenario's catch — reuses this one outcome and never re-reads the
  // file. A run whose emitted records drift from the scenario's committed
  // manifest can never compose pass (the composer turns any mismatch into a
  // checks-stage indeterminate). Absent file = null = legacy composition. A
  // committed-but-unparseable manifest is repository misconfiguration and
  // stages as setup — distinct from a runtime record mismatch, which stays
  // checks-stage in the composer.
  let expectedChecks: CheckManifest | null;
  try {
    expectedChecks = readManifest(a.scenarioDir);
  } catch (err: unknown) {
    throw new RunnerError(
      `checks-manifest.json unparseable in ${a.scenarioDir}: ${err instanceof Error ? err.message : String(err)}`,
      'setup',
    );
  }
  expectedChecksCache.manifest = expectedChecks;

  // 5. Coding-agent gating: honor the `# coding-agents:` directive before any
  //    side effect, so a direct `quorum run` against an excluded agent skips.
  const allowed = parseCodingAgentsDirective(checksSh);
  if (allowed && !allowed.includes(a.codingAgent)) {
    return writeIndeterminate({
      finalReason: `requires coding-agents: ${allowed.join(', ')}`,
    });
  }

  // 6. Claude-family binary PATH preflight: fail fast at setup if the CLI is
  //    not installed, rather than deep in the gauntlet run. required_env is
  //    NOT re-checked here — it validated once, against the effective
  //    environment, inside loadAgentConfig above.
  preflightCodingAgentBinary(cfg, os);

  const agent = resolveAgent(cfg, os, osTarget, resolvedCredential?.api);

  // setup: isolated config + workdir, claude provisioning, then setup.sh.
  const workdir = join(runDir, 'coding-agent-workdir');
  mkdirSync(workdir, { recursive: true });
  // Throwaway $HOME for the coding agent under test — always on, every agent.
  // Run-dir-relative so it's captured and reaped with the run (no mkdtemp / no
  // runtimeCleanupDirs). The launchers pin HOME/XDG/TMPDIR to it via
  // $QUORUM_HOME_ENV; pre-create the XDG base dirs + TMPDIR so every agent (and
  // opencode's capture subprocess) finds them present.
  const runHomeDir =
    a.campaignAttemptDir === undefined
      ? join(runDir, 'home')
      : join(a.campaignAttemptDir, 'home');
  for (const dir of [runHomeDir, ...xdgHomeSubdirs(runHomeDir)]) {
    mkdirSync(dir, { recursive: true });
  }
  // The agent's isolated config dir: rooted under the throwaway home at the
  // agent's home_config_subdir (it finds config via its $HOME default and the
  // launcher omits the config-dir env var).
  const configDir = agentConfigDir(cfg, runHomeDir);
  const home = {
    configDir,
    workdir,
    // skeletonRoot default = the coding-agents dir itself, so an agent that ships
    // a <family>-home-skeleton there gets it copied. Only CodexAgent consumes it
    // now (claude no longer seeds an onboarding skeleton).
    skeletonRoot: a.skeletonRoot ?? a.codingAgentsDir,
    // The scenario dir, so provisioning can consume per-scenario config
    // fragments (codex's codex.config.toml) from the same place setup.sh and
    // checks.sh live.
    scenarioDir: a.scenarioDir,
    // The run's superpowers spec, threaded to every adapter (undefined =
    // legacy ambient behavior; explicit modes never fall back to host env).
    superpowers: a.superpowers,
    // The requested effort level, delivered by the adapter that knows how.
    effort: a.effort,
  };
  // copilot is special-cased: it mints a per-run session id, threads it through
  // provisionCopilot, and returns the rich CopilotProvisioning record the runner
  // needs for the $QUORUM_COPILOT_SESSION_ID substitution and the post-run
  // secret-leak / session-state cascade. Every other agent uses the declarative
  // provision() motion.
  //
  // The provision env map is consumed entirely PRE-SPAWN — launcher
  // substitutions (kimi, the non-linux $WIN_* set) and runtime cleanup
  // registration. It never reaches the gauntlet child env (the spawn takes
  // only the allowlist projection plus the quorum-owned overlays).
  let copilotProvisioning: CopilotProvisioning | undefined;
  let provisionEnv: Record<string, string>;
  if (cfg.name === 'copilot' && agent instanceof CopilotAgent) {
    copilotProvisioning = agent.provisionCopilot(
      home,
      defaultCommandRunner,
      crypto.randomUUID(),
    );
    provisionEnv = copilotProvisioning.env;
  } else {
    provisionEnv = agent.provision(
      home,
      defaultCommandRunner,
      resolvedCredential,
    );
  }
  // Track any secret temp dir provisioning created outside the run root (kimi's
  // runtime-env mkdtemp) so the runInner finally reaps it. Pushed AFTER provision
  // returns, so this covers the success path and every later run-exit; a
  // provision that THROWS after writing the secret file is the one window not
  // covered here.
  cleanupDirs.push(...runtimeCleanupDirs(provisionEnv));
  // DSH resolves its binary at provision time (DSH_BINARY override, else PATH),
  // so the version probe must read the RESOLVED path, not the YAML's bare name —
  // otherwise a host-side run through DSH_BINARY records a null agent_cli_version.
  runAgentCache.resolvedBinary = provisionEnv['DSH_BINARY'] ?? null;
  // Graceful stop, setup boundary: a stop recorded before setup.sh runs
  // means the run (and any spend behind it) never starts.
  if (await stopRequested(a)) throw new RunStoppedError();
  // setup.sh needs QUORUM_REPO_ROOT (some fixtures resolve repo-relative paths /
  // setup-helpers against it). QUORUM_CODING_AGENT lets agent-aware setup steps
  // (e.g. inject-user-preference) target the ambient instructions file THIS agent
  // honors, so scenarios stay harness-agnostic.
  runSetup(
    a.scenarioDir,
    workdir,
    {
      QUORUM_REPO_ROOT: repoRoot(),
      QUORUM_CODING_AGENT: a.codingAgent,
      QUORUM_CODING_AGENT_HOME: runHomeDir,
    },
    a.superpowers,
  );
  // Windows runtime: runSetup built the workdir locally; push it to the guest so
  // the SSH-launched agent works in it. (Local model: agent runs here, no push.)
  if (os !== 'linux' && remoteConfig !== undefined) {
    new RemoteExecution(remoteConfig, defaultCommandRunner).pushWorkdir(
      workdir,
      basename(runDir),
    );
  }

  const checksRepoRoot = repoRoot();

  // Graceful stop, pre-checks boundary: a stop recorded during setup.sh
  // (or provisioning) stops the run before checks and the gauntlet launch.
  if (await stopRequested(a)) throw new RunStoppedError();
  // pre-checks: a crash is an error stage; a failed assertion is a verdict.
  // checks.sh is guaranteed present (the missing-checks guard returned early).
  const pre = await runPhase({
    checksSh,
    phase: 'pre',
    workdir,
    repoRoot: checksRepoRoot,
    runDir,
    scenarioDir: a.scenarioDir,
    configDir,
    codingAgent: a.codingAgent,
    superpowers: a.superpowers,
    scratchRoot: a.checkScratchRoot,
  });
  if (pre.exitCode !== 0) {
    return compose({
      gauntlet: null,
      checks: [...pre.records],
      captureEmpty: false,
      error: {
        stage: 'checks',
        message: `pre-checks crashed (exit ${pre.exitCode})${crashHint(pre.stderr)}`,
      },
      expected: expectedChecks,
    });
  }
  if (pre.records.some((r) => !r.passed)) {
    return compose({
      gauntlet: null,
      checks: [...pre.records],
      captureEmpty: false,
      error: null,
      expected: expectedChecks,
    });
  }

  // drive gauntlet. launch cwd honors a .quorum-launch-cwd sentinel written by
  // setup.sh, else the workdir. A sentinel naming a path that does not exist is a
  // runner error, not a silent launch from a nonexistent cwd. Resolved before the
  // opencode snapshot, which is keyed on the launch cwd.
  let launchCwd = resolveLaunchCwd(workdir);

  // antigravity launch-cwd preparation: (1) git-exclude the per-run project
  // marker so it never dirties the launch repo; (2) when the launch cwd has a
  // hidden path component (quorum runs live under .codex/ etc.) expose it through
  // a visible temp symlink, since Antigravity rejects --add-dir workspaces with
  // hidden components; (3) re-write trusted-workspaces settings against the
  // RESOLVED launch cwd (provision wrote them against the raw workdir, before the
  // sentinel/symlink was known).
  if (cfg.normalizer === 'antigravity') {
    excludeAntigravityProjectMarker(launchCwd);
    launchCwd = prepareAntigravityLaunchCwd(launchCwd, runDir);
    writeAntigravitySettings(configDir, launchCwd);
  }

  // snapshot the agent session-log dir before the run (substitute env vars +
  // expand a leading ~). session_log_dir templates reference $QUORUM_AGENT_HOME.
  const logDir = resolveSessionLogDir(cfg.session_log_dir, {
    QUORUM_AGENT_HOME: runHomeDir,
  });

  // opencode does not write capturable session logs on its own: snapshot the
  // pre-existing session ids before the run so the post-run export can diff to
  // the NEW ones. An OpenCodeCaptureError -> capture indeterminate.
  let opencodeSessionSnapshot = new Set<string>();
  if (cfg.normalizer === 'opencode') {
    try {
      opencodeSessionSnapshot = snapshotOpencodeSessions({
        home: configDir,
        launchCwd,
      });
    } catch (e: unknown) {
      if (e instanceof OpenCodeCaptureError) {
        return writeIndeterminate({
          finalReason: `OpenCode session snapshot failed: ${e.message}`,
          checks: pre.records,
          error: { stage: 'capture', message: e.message },
        });
      }
      throw e;
    }
  }

  // hermes sessions are not files either: they live in a SQLite store
  // (~/.hermes/state.db). Snapshot the pre-existing session ids before the
  // run so the post-run export can diff to the NEW ones. A
  // HermesCaptureError -> capture indeterminate.
  let hermesSessionSnapshot = new Set<string>();
  if (cfg.normalizer === 'hermes') {
    try {
      hermesSessionSnapshot = snapshotHermesSessions({
        home: runHomeDir,
        launchCwd,
      });
    } catch (e: unknown) {
      if (e instanceof HermesCaptureError) {
        return writeIndeterminate({
          finalReason: `Hermes session snapshot failed: ${e.message}`,
          checks: pre.records,
          error: { stage: 'capture', message: e.message },
        });
      }
      throw e;
    }
  }

  // DSH stores each session as a zstd-compressed JSONL file under
  // <configDir>/sessions/<encoded-cwd>/<id>/, so the generic snapshot/diff path
  // cannot read it. Snapshot the pre-existing session ids before the run; the
  // post-run export decompresses the NEW ones into the file-diffed log dir.
  let dshSessionSnapshot = new Set<string>();
  if (cfg.normalizer === 'dsh') {
    dshSessionSnapshot = snapshotDshSessions(configDir);
  }

  const snapshot = snapshotDir(logDir, cfg.session_log_glob);

  // Populate <runDir>/gauntlet-agent/context/ with the per-agent HOWTO +
  // launcher, burning resolved absolute paths into every $… placeholder. tmux
  // strips arbitrary env from new sessions, so the QA agent reads concrete
  // paths from the substituted files rather than from env inheritance.
  const family = cfg.runtime_family ?? cfg.name;
  const normalizationContext =
    family === 'pi' ? piCustomProviderContext(resolvedCredential) : undefined;
  const isRemote = os !== 'linux';
  const launchAgentPath = join(
    runDir,
    'gauntlet-agent',
    'context',
    'launch-agent',
  );
  const substitutions = buildContextSubstitutions({
    launchCwd,
    launchAgentPath,
    runHomeDir,
    family,
    superpowers: a.superpowers,
  });
  // Provision-supplied substitutions. For LOCAL claude these are the auth
  // env-file path the launcher sources; the path is deterministic
  // (configDir/.claude-env, written by ClaudeAgent.provision), so the runner
  // derives it rather than threading it back through provision(). A remote
  // claude (claude-windows) uses neither — its launcher SSHes to the guest and
  // the model is baked into the guest launch.cmd.
  if (family === 'claude' && !isRemote) {
    const claudeEnvFile = join(configDir, CLAUDE_ENV_FILE_NAME);
    substitutions['$CLAUDE_ENV_FILE'] = claudeEnvFile;
    substitutions['$CLAUDE_ENV_FILE_SH'] = shellSingleQuote(claudeEnvFile);
    substitutions['$CLAUDE_MODEL'] =
      resolvedCredential?.model ?? cfg.model ?? '';
  }
  if (family === 'fake' && !isRemote) {
    const fakeEnvFile = join(runHomeDir, '.fake-env');
    const subjectEnvName = resolvedCredential?.api_key_env;
    if (subjectEnvName === undefined) {
      throw new ProvisionError(
        'fake subject credential must declare api_key_env',
      );
    }
    const subjectKey = getEnv(subjectEnvName);
    if (subjectKey === undefined || subjectKey === '') {
      throw new ProvisionError(
        `fake subject env var ${subjectEnvName} is unset/empty`,
      );
    }
    writePrivateFileNoFollow(
      fakeEnvFile,
      `${subjectEnvName}=${shellSingleQuote(subjectKey)}\n`,
    );
    substitutions['$QUORUM_SUBJECT_FILE'] = fakeEnvFile;
    substitutions['$QUORUM_SUBJECT_FILE_SH'] = shellSingleQuote(fakeEnvFile);
  }
  // Per-agent env-file substitutions the runner derives from configDir as
  // deterministic config-dir-relative paths.
  if (cfg.name === 'gemini') {
    const geminiEnvFile = join(configDir, '.gemini-env');
    substitutions['$GEMINI_ENV_FILE'] = geminiEnvFile;
    substitutions['$GEMINI_ENV_FILE_SH'] = shellSingleQuote(geminiEnvFile);
    // The gemini launcher's GEMINI_DEFAULT_AUTH_TYPE reads $GEMINI_AUTH_TYPE_SH;
    // resolve it the same way GeminiAgent.provision does. Mirrors the
    // $CLAUDE_MODEL pattern.
    const geminiAuth = geminiAuthType();
    substitutions['$GEMINI_AUTH_TYPE'] = geminiAuth;
    substitutions['$GEMINI_AUTH_TYPE_SH'] = shellSingleQuote(geminiAuth);
  }
  if (cfg.name === 'pi') {
    substitutions['$PI_ENV_FILE'] = join(configDir, 'pi.env');
  }
  if (cfg.name === 'codex') {
    const codexEnvFile = join(configDir, 'codex-api.env');
    substitutions['$CODEX_ENV_FILE'] = codexEnvFile;
    substitutions['$CODEX_ENV_FILE_SH'] = shellSingleQuote(codexEnvFile);
  }
  if (cfg.name === 'dsh') {
    Object.assign(substitutions, dshLaunchSubstitutions(provisionEnv));
  }
  if (family === 'serf') {
    const serfModel = resolvedCredential?.model ?? cfg.model ?? '';
    const serfKeyEnv = resolvedCredential
      ? resolveApiKeyEnvName(resolvedCredential, 'ANTHROPIC_API_KEY')
      : 'ANTHROPIC_API_KEY';
    substitutions['$SERF_MODEL'] = serfModel;
    substitutions['$SERF_MODEL_SH'] = shellSingleQuote(serfModel);
    substitutions['$SERF_API_KEY_ENV'] = serfKeyEnv ?? '';
    substitutions['$SERF_API_KEY_ENV_SH'] = shellSingleQuote(serfKeyEnv ?? '');
    // The private per-run env file SerfAgent.provision writes (mode 0600,
    // exactly the selected name/value); deterministic config-dir-relative
    // path, mirroring the codex-api.env pattern.
    const serfEnvFile = join(configDir, SERF_API_ENV_FILE_NAME);
    substitutions['$SERF_ENV_FILE'] = serfEnvFile;
    substitutions['$SERF_ENV_FILE_SH'] = shellSingleQuote(serfEnvFile);
  }
  if (cfg.name === 'copilot' && copilotProvisioning !== undefined) {
    // Use the provisioning record's env file + minted session id so the
    // launcher's `--session-id "$QUORUM_COPILOT_SESSION_ID"` resolves and the
    // capture can find the matching session-state/<id>/events.jsonl.
    substitutions['$COPILOT_ENV_FILE'] = copilotProvisioning.envFile;
    substitutions['$COPILOT_ENV_FILE_SH'] = shellSingleQuote(
      copilotProvisioning.envFile,
    );
    substitutions['$QUORUM_COPILOT_SESSION_ID'] = copilotProvisioning.sessionId;
    // Mirrors the $CLAUDE_MODEL pattern: the credential's model reaches the
    // launcher's --model flag, so distinct credentials test distinct models.
    substitutions['$COPILOT_MODEL_SH'] = shellSingleQuote(
      resolvedCredential?.model ?? cfg.model ?? '',
    );
  }
  if (cfg.normalizer === 'kimi') {
    // KimiAgent.provision returns $KIMI_ENV_FILE / $KIMI_BINARY in its extra-env
    // map; thread them into the context-dir substitution set so the kimi-context
    // launcher's `. "$KIMI_ENV_FILE"` / `exec $KIMI_BINARY` resolve under `set -u`.
    Object.assign(substitutions, kimiLaunchSubstitutions(provisionEnv));
  }
  // Windows runtime: the WindowsClaudeAgent.provision return value carries the
  // $WIN_* launcher substitutions; merge them so the SSH launcher resolves.
  if (os !== 'linux') {
    Object.assign(substitutions, provisionEnv);
  }
  // $SUPERPOWERS_PLUGIN_ARGS must never survive substitution (it always has
  // an expansion); under none mode a surviving raw $SUPERPOWERS_ROOT anywhere
  // in populated context — launcher or scenario-authored content — is a loud
  // setup error, since the templates splice the structured placeholder and
  // the map drops the raw key entirely.
  const forbiddenPlaceholders = [
    ...(family === 'claude' && !isRemote
      ? ['$CLAUDE_MODEL']
      : family === 'serf'
        ? ['$SERF_MODEL', '$SERF_API_KEY_ENV']
        : cfg.name === 'copilot'
          ? ['$COPILOT_MODEL_SH']
          : []),
    '$SUPERPOWERS_PLUGIN_ARGS',
    ...(a.superpowers?.mode === 'none' ? ['$SUPERPOWERS_ROOT'] : []),
  ];
  populateContextDir({
    codingAgentsDir: a.codingAgentsDir,
    codingAgent: contextDirName(cfg, os),
    runDir,
    substitutions,
    required: family === 'claude' || family === 'serf' || family === 'fake',
    forbiddenPlaceholders,
  });

  // The gauntlet child env base: every agent gets the GAUNTLET_ENV_ALLOWLIST
  // projection of the host env; copilot keeps its stricter allowlist, where a
  // proxy var carrying credentialed userinfo is additionally rejected
  // (copilotGauntletEnv can throw a ProvisionError -> mapped to a setup
  // indeterminate).
  const gauntletEnvBaseValue =
    cfg.name === 'copilot'
      ? copilotGauntletEnv(envSnapshot())
      : gauntletEnvBase(envSnapshot());

  if (conversationNormalizer !== null && assessmentBudget !== null) {
    return runPreparedConversation({
      runDir,
      normalizationContext,
      scenarioDir: a.scenarioDir,
      storyPath,
      launcherPath: launchAgentPath,
      workdir,
      launchCwd,
      runHomeDir,
      configDir,
      codingAgent: a.codingAgent,
      normalizer: conversationNormalizer,
      logDir,
      logGlob: cfg.session_log_glob,
      snapshot,
      ...(cfg.normalizer === 'dsh'
        ? { sessionSnapshot: dshSessionSnapshot }
        : {}),
      checksSh,
      checksRepoRoot,
      preRecords: [...pre.records],
      expectedChecks,
      ...(a.checkScratchRoot !== undefined
        ? { checkScratchRoot: a.checkScratchRoot }
        : {}),
      ...(a.superpowers !== undefined ? { superpowers: a.superpowers } : {}),
      gauntletBin: a.gauntletBin ?? 'gauntlet',
      graderModel: a.graderModel ?? GRADER_MODEL,
      maxTime: maxTime ?? '10m',
      assessmentBudget,
      envBase: gauntletEnvBaseValue,
      shouldStop: a.shouldStop ?? (() => false),
      identity,
    });
  }

  writePhase(runDir, 'agent', identity);

  // antigravity: the run's agy operates ONLY on the per-run seeded token
  // inside the throwaway home (HOME + --gemini_dir pinned by provisioning and
  // the launcher), so a mid-run kill can no longer corrupt any operator
  // credential — the old host ~/.gemini backup/restore path is gone with the
  // host-credential exposure it worked around. A live AgyRateLimitWatcher
  // tails the run's agy.log during the drive and, on a confirmed Code Assist
  // 429, tears down gauntlet's private tmux server so the cell fails fast
  // instead of burning its full budget.
  const isAntigravity = cfg.normalizer === 'antigravity';
  let watcher: AgyRateLimitWatcher | null = null;
  if (isAntigravity) {
    const agyLog = join(configDir, 'agy.log');
    mkdirSync(join(agyLog, '..'), { recursive: true });
    if (!existsSync(agyLog)) {
      // Pre-touch for a stable inode: agy (not quorum) creates the log when the
      // QA agent runs the launcher, which races the watcher's first poll.
      writeFileSync(agyLog, '');
    }
    watcher = new AgyRateLimitWatcher(agyLog, runDir, {
      teardown: (target: string) =>
        killGauntletTmuxForRun(target, (scratch) => killRunTmuxServer(scratch)),
    });
    watcher.start();
  }

  // Graceful stop, gauntlet-launch boundary: the last gate before provider
  // spend — a stop recorded during pre-checks or agent provisioning means
  // no gauntlet child ever spawns.
  if (await stopRequested(a)) throw new RunStoppedError();
  let gauntlet: GauntletLayer;
  try {
    ({ gauntlet } = await invokeGauntlet({
      storyPath,
      targetBinary: cfg.binary,
      runDir,
      maxTime,
      projectPrompt: cfg.project_prompt,
      tuiInputGuard: existsSync(
        join(runDir, 'gauntlet-agent', 'tui-input-guard'),
      )
        ? join(runDir, 'gauntlet-agent', 'tui-input-guard')
        : undefined,
      graderModel: a.graderModel,
      launchCwd,
      runHomeDir,
      envBase: gauntletEnvBaseValue,
      gauntletBin: a.gauntletBin,
    }));
  } finally {
    if (watcher !== null) {
      await watcher.stop();
    }
  }

  // antigravity mid-run rate-limit short-circuit: when the watcher tripped, agy
  // was killed and the run dir has no usable transcript.
  // Intercept BEFORE the capture cascade so it surfaces as a recognizable
  // rate-limit verdict carrying ANTIGRAVITY_RATE_LIMIT_MARKER (for run_all's
  // latch) rather than a generic empty-trace capture indeterminate.
  if (watcher?.tripped) {
    return writeIndeterminate({
      finalReason:
        'antigravity hit a Code Assist rate limit mid-run; agy was ' +
        'killed and produced no usable transcript',
      gauntlet,
      checks: pre.records,
      error: {
        stage: 'gauntlet',
        message: `${ANTIGRAVITY_RATE_LIMIT_MARKER}: agy hit RESOURCE_EXHAUSTED mid-run; killed`,
      },
    });
  }

  // antigravity: a rate-limited Code Assist backend detected in the completed
  // agy.log (the watcher may not have tripped if the 429 landed late) is an
  // environmental indeterminate, not pass/fail. This precedes the capture
  // handling.
  if (isAntigravity) {
    const reason = antigravityRateLimitReason(configDir);
    if (reason !== null) {
      return writeIndeterminate({
        finalReason: reason,
        gauntlet,
        checks: pre.records,
        error: { stage: 'gauntlet', message: reason },
      });
    }
  }

  // opencode: after gauntlet exits, export the NEW sessions into the file-diffed
  // session-log dir so the generic capture can see them. Without this every
  // opencode run captures zero rows. An OpenCodeCaptureError -> capture
  // indeterminate carrying the gauntlet layer.
  let opencodeExportedPaths: readonly string[] = [];
  if (cfg.normalizer === 'opencode') {
    try {
      opencodeExportedPaths = exportOpencodeSessions({
        opencodeHome: configDir,
        exportDir: logDir,
        launchCwd,
        snapshot: opencodeSessionSnapshot,
      });
    } catch (e: unknown) {
      if (e instanceof OpenCodeCaptureError) {
        return writeIndeterminate({
          finalReason: `OpenCode session export failed: ${e.message}`,
          gauntlet,
          checks: pre.records,
          error: { stage: 'capture', message: e.message },
        });
      }
      throw e;
    }
  }

  // hermes: after gauntlet exits, export the NEW sessions (SQLite-stored, not
  // files) into the file-diffed session-log dir so the generic capture can see
  // them. Without this every hermes run captures zero rows. A
  // HermesCaptureError -> capture indeterminate carrying the gauntlet layer.
  let hermesExportedPaths: readonly string[] = [];
  if (cfg.normalizer === 'hermes') {
    try {
      hermesExportedPaths = exportHermesSessions({
        hermesHome: runHomeDir,
        exportDir: logDir,
        launchCwd,
        snapshot: hermesSessionSnapshot,
      });
    } catch (e: unknown) {
      if (e instanceof HermesCaptureError) {
        return writeIndeterminate({
          finalReason: `Hermes session export failed: ${e.message}`,
          gauntlet,
          checks: pre.records,
          error: { stage: 'capture', message: e.message },
        });
      }
      throw e;
    }
  }

  // dsh: after gauntlet exits, decompress the NEW sessions into the file-diffed
  // session-log dir so the generic capture can see them. A DshCaptureError ->
  // capture indeterminate carrying the gauntlet layer.
  let dshExportedPaths: readonly string[] = [];
  if (cfg.normalizer === 'dsh') {
    try {
      dshExportedPaths = exportDshSessions({
        dshHome: configDir,
        exportDir: logDir,
        snapshot: dshSessionSnapshot,
      });
    } catch (e: unknown) {
      if (e instanceof DshCaptureError) {
        return writeIndeterminate({
          finalReason: `DSH session export failed: ${e.message}`,
          gauntlet,
          checks: pre.records,
          error: { stage: 'capture', message: e.message },
        });
      }
      throw e;
    }
  }

  // Windows runtime: pull the guest's session logs + workdir into the local run
  // dir so the pre-run snapshot diff and post-checks see them (reproduce the
  // local artifact layout). Must precede the capture diff below.
  if (os !== 'linux' && remoteConfig !== undefined) {
    try {
      new RemoteExecution(remoteConfig, defaultCommandRunner).captureBack(
        runHomeDir,
        workdir,
        basename(runDir),
      );
    } catch (e: unknown) {
      return writeIndeterminate({
        finalReason: `capture: ${(e as Error).message}`,
        gauntlet,
        checks: pre.records,
        error: { stage: 'capture', message: (e as Error).message },
      });
    }
  }

  // capture tool calls + token usage from the new session logs. The
  // empty-capture retry/guard re-diffs a session log still being flushed when the
  // post-drive diff runs, so a transient race does not become a permanent capture
  // indeterminate.
  const capture = captureToolCallsWithRetry(
    {
      logDir,
      logGlob: cfg.session_log_glob,
      snapshot,
      normalizer: cfg.normalizer,
      runDir,
      launchCwd,
      normalizationContext,
    },
    { attempts: CAPTURE_RETRY_ATTEMPTS, delayMs: CAPTURE_RETRY_DELAY_MS },
  );
  // captureTokenUsage writes coding-agent-token-usage.json as a side effect
  // (null when obol cannot price); economics reads that file, so the returned
  // path is not needed here, but the promise still has an owner.
  const tokenUsagePath = await captureTokenUsage({
    logDir,
    logGlob: cfg.session_log_glob,
    snapshot,
    normalizer: cfg.normalizer,
    runDir,
    launchCwd,
    normalizationContext,
  });

  try {
    for (const source of capture.sourceLogs) {
      const path = relative(logDir, source);
      const target = join(runDir, 'evidence/native', path);
      const retainedSource = regularFile(logDir, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(retainedSource, target);
    }
  } catch (error) {
    return writeIndeterminate({
      finalReason: `Native session retention failed: ${String(error)}`,
      gauntlet,
      checks: pre.records,
      error: { stage: 'capture', message: String(error) },
    });
  }

  // Labeled Serf/OpenRouter campaigns require two independent capture proofs:
  // ATIF/obol token evidence plus metadata attesting every returned generation
  // id to the selected model/provider/preset. This deliberately happens before
  // the normal post-check phase, so a route or charge gap cannot look like a
  // comparable file/check success.
  if (
    family === 'serf' &&
    resolvedCredential !== undefined &&
    isSerfOpenRouterCampaignCredentialV1(resolvedCredential)
  ) {
    const { labels } = resolvedCredential;
    if (tokenUsagePath === null) {
      return openRouterCaptureIndeterminate(
        gauntlet,
        pre.records,
        'OpenRouter token usage evidence was not captured',
      );
    }

    const trajectory = capturedTrajectory(capture.path);
    if (trajectory === null) {
      return openRouterCaptureIndeterminate(
        gauntlet,
        pre.records,
        'OpenRouter trajectory evidence was not captured',
      );
    }

    let apiKey: string;
    try {
      const resolvedApiKey = resolveApiKey(
        resolvedCredential,
        'ANTHROPIC_API_KEY',
      );
      if (resolvedApiKey.kind !== 'env') {
        return openRouterCaptureIndeterminate(
          gauntlet,
          pre.records,
          'OpenRouter route attestation requires an API key',
        );
      }
      apiKey = resolvedApiKey.value;
    } catch {
      return openRouterCaptureIndeterminate(
        gauntlet,
        pre.records,
        'OpenRouter route attestation could not resolve the selected API key',
      );
    }

    try {
      const attestation = await captureOpenRouterGenerations({
        generationIds: openRouterGenerationIds(trajectory),
        apiKey,
        labels,
        fetchFn: a.openRouterFetch ?? fetch,
      });
      try {
        (a.openRouterAttestationWriter ?? writeOpenRouterAttestationAtomically)(
          runDir,
          attestation,
        );
      } catch {
        return openRouterCaptureIndeterminate(
          gauntlet,
          pre.records,
          'OpenRouter generation metadata could not be written',
        );
      }
      if (attestation.charged_cost_usd === null) {
        return openRouterCaptureIndeterminate(
          gauntlet,
          pre.records,
          'OpenRouter generation metadata had no charged cost',
        );
      }
    } catch (error: unknown) {
      if (error instanceof OpenRouterAttestationError) {
        return openRouterCaptureIndeterminate(
          gauntlet,
          pre.records,
          'OpenRouter generation route attestation failed',
        );
      }
      throw error;
    }
  }
  const captureEmpty = capture.availability !== 'available';

  // opencode export/capture snapshot mismatch, checked before the strict
  // cascade: the export wrote session files but the file-diff capture saw none as
  // new — an export-snapshot timing problem rather than a genuinely empty run.
  if (
    cfg.normalizer === 'opencode' &&
    capture.sourceLogs.length === 0 &&
    opencodeExportedPaths.length > 0
  ) {
    return writeIndeterminate({
      finalReason:
        'OpenCode exported session files, but file-diff capture did not ' +
        'see them as new; check export snapshot timing',
      gauntlet,
      checks: pre.records,
      error: {
        stage: 'capture',
        message: 'OpenCode export/capture snapshot mismatch',
      },
    });
  }

  // hermes export/capture snapshot mismatch, same rationale as opencode's: the
  // export wrote session files but the file-diff capture saw none as new — an
  // export-snapshot timing problem rather than a genuinely empty run.
  if (
    cfg.normalizer === 'hermes' &&
    capture.sourceLogs.length === 0 &&
    hermesExportedPaths.length > 0
  ) {
    return writeIndeterminate({
      finalReason:
        'Hermes exported session files, but file-diff capture did not ' +
        'see them as new; check export snapshot timing',
      gauntlet,
      checks: pre.records,
      error: {
        stage: 'capture',
        message: 'Hermes export/capture snapshot mismatch',
      },
    });
  }

  // dsh export/capture snapshot mismatch, same rationale as opencode's and
  // hermes's: the export wrote session files but the file-diff capture saw none
  // as new — an export-snapshot timing problem rather than a genuinely empty run.
  if (
    cfg.normalizer === 'dsh' &&
    capture.sourceLogs.length === 0 &&
    dshExportedPaths.length > 0
  ) {
    return writeIndeterminate({
      finalReason:
        'DSH exported session files, but file-diff capture did not ' +
        'see them as new; check export snapshot timing',
      gauntlet,
      checks: pre.records,
      error: {
        stage: 'capture',
        message: 'DSH export/capture snapshot mismatch',
      },
    });
  }

  // copilot post-capture branch, run ahead of the generic strict-capture
  // cascade: secret-leak scan + expected/unexpected session-state log checks,
  // using the provisioning record.
  if (cfg.normalizer === 'copilot' && copilotProvisioning !== undefined) {
    const copilotVerdict = copilotCascadeVerdict({
      runDir,
      sessionLogDir: logDir,
      expectedEventsLog: copilotProvisioning.expectedEventsLog,
      envFile: copilotProvisioning.envFile,
      secretValues: copilotProvisioning.secretValues,
      sourceLogs: capture.sourceLogs,
      gauntlet,
      preRecords: pre.records,
    });
    if (copilotVerdict !== null) {
      return copilotVerdict;
    }
  }

  // Per-normalizer strict-capture / diagnostic cascade. A strict backend
  // (claude/gemini/antigravity/opencode/pi/kimi) that produced no usable
  // transcript is an indeterminate with a backend-specific reason — independent
  // of whether any deterministic check exists, which the generic composer
  // captureEmpty path cannot cover.
  const cascade = captureCascadeVerdict({
    normalizer: cfg.normalizer,
    logDir,
    logGlob: cfg.session_log_glob,
    snapshot,
    launchCwd,
    captureResult: {
      sourceLogs: capture.sourceLogs,
      rowCount: capture.rowCount,
      availability: capture.availability,
      errors: capture.errors,
    },
    gauntlet,
    preRecords: pre.records,
    runDir,
  });
  if (cascade !== null) {
    return cascade;
  }

  // post-checks: again a crash is an error stage, a failure flows to compose.
  // Graceful stop, post-checks boundary: the spend completed, but a stop
  // recorded during capture stops the run before checks compose.
  if (await stopRequested(a)) throw new RunStoppedError();
  writePhase(runDir, 'checks', identity);
  const post = await runPhase({
    checksSh,
    phase: 'post',
    workdir,
    repoRoot: checksRepoRoot,
    transcriptPath: capture.path,
    captureAvailability: capture.availability,
    runDir,
    scenarioDir: a.scenarioDir,
    configDir,
    codingAgent: a.codingAgent,
    superpowers: a.superpowers,
    scratchRoot: a.checkScratchRoot,
  });
  const postFailure = postCaptureFailureVerdict({
    captureAvailability: capture.availability,
    normalizer: cfg.normalizer,
    logDir,
    logGlob: cfg.session_log_glob,
    snapshot,
    runDir,
    launchCwd,
    gauntlet,
    checks: [...pre.records, ...post.records],
    captureEmpty,
    expected: expectedChecks,
    post,
  });
  if (postFailure !== null) {
    return postFailure;
  }

  // compose + attach economics (opaque at this layer).
  const verdict = compose({
    gauntlet,
    checks: [...pre.records, ...post.records],
    captureEmpty,
    error: null,
    expected: expectedChecks,
  });
  // Economics is measurement, never worth losing a verdict over: a wrong-typed
  // artifact (version skew, tampering, a legacy pre-obol usage file) degrades to
  // a null economics block rather than crashing the composed verdict.
  const economics = await safeBuildRunEconomics(runDir);
  return {
    ...verdict,
    economics:
      economics === null ? null : OpaqueEconomicsSchema.parse(economics),
  };
}

// build_run_economics, isolated: any throw degrades to a null economics block so
// it cannot destroy an already-composed verdict.
async function safeBuildRunEconomics(
  runDir: string,
): Promise<Awaited<ReturnType<typeof buildRunEconomics>> | null> {
  try {
    return await buildRunEconomics(runDir);
  } catch {
    return null;
  }
}
