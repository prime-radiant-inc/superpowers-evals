import {
  ATIF_SCHEMA_VERSION,
  type AtifAgent,
  type AtifMetrics,
  type AtifObservationResult,
  type AtifStep,
  type AtifToolCall,
  type AtifTrajectory,
} from '../atif/types.ts';
import { validateTrajectory } from '../atif/validate.ts';
import { canonicalizeAgentPrompt } from './agent-prompt.ts';
import type { AtifNormalizationContext } from './context.ts';

// DSH names its tools in lowercase and uses its own argument keys. The transcript
// detectors (src/detect/, src/check/verbs.ts) match canonical names and the
// `skill` / `prompt` argument keys, so map at the adapter boundary rather than
// widening the detectors. Every other name passes through unchanged so a DSH-only
// tool stays visible to tool-called / tool-arg-match.
const DSH_TOOL_MAP: Readonly<Record<string, string>> = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  glob: 'Glob',
  grep: 'Grep',
  skill: 'Skill',
  subagent: 'Agent',
  subagent_fork: 'Agent',
};

// DSH's skill tool carries the skill name under `name`; the detector reads
// `skill`. Rename losslessly: the raw row survives in the retained session log.
function canonicalizeSkillName(args: Record<string, unknown>) {
  if ('skill' in args || !('name' in args)) return args;
  const { name, ...rest } = args;
  return { ...rest, skill: name };
}

interface DshRow {
  type?: string;
  data?: unknown;
  time?: unknown;
  [key: string]: unknown;
}

interface DshContentBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

interface DshUsage {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function isoTimestamp(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined;
}

function blocksOf(content: unknown): DshContentBlock[] {
  return Array.isArray(content)
    ? content.filter((block): block is DshContentBlock => isRecord(block))
    : [];
}

function textOf(content: unknown, kind: string): string {
  return blocksOf(content)
    .filter((block) => block.type === kind && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n')
    .trim();
}

function usageMetrics(usage: unknown): AtifMetrics | undefined {
  if (!isRecord(usage)) return undefined;
  const typed = usage as DshUsage;
  const metrics: AtifMetrics = {};
  const prompt = numberOrUndefined(typed.inputTokens);
  const completion = numberOrUndefined(typed.outputTokens);
  const cached = numberOrUndefined(typed.cacheReadTokens);
  if (prompt !== undefined) metrics.prompt_tokens = prompt;
  if (completion !== undefined) metrics.completion_tokens = completion;
  if (cached !== undefined) metrics.cached_tokens = cached;
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function toolCallOf(block: DshContentBlock): AtifToolCall | undefined {
  if (block.type !== 'tool-call' || typeof block.id !== 'string') {
    return undefined;
  }
  const name = typeof block.name === 'string' ? block.name : '';
  let args: Record<string, unknown> = {};
  if (typeof block.arguments === 'string') {
    try {
      const parsed = JSON.parse(block.arguments) as unknown;
      if (isRecord(parsed)) args = parsed;
    } catch {
      args = { raw: block.arguments };
    }
  } else if (isRecord(block.arguments)) {
    args = block.arguments;
  }
  const canonical = DSH_TOOL_MAP[name] ?? name;
  if (canonical === 'Skill') args = canonicalizeSkillName(args);
  return canonicalizeAgentPrompt({
    tool_call_id: block.id,
    function_name: canonical,
    arguments: args,
  });
}

function observationText(content: unknown): string | undefined {
  const text = textOf(content, 'text');
  return text === '' ? undefined : text;
}

/**
 * Normalize a decompressed DSH `session.v4.jsonl` into an ATIF trajectory.
 *
 * Row vocabulary this reads: `session`, `user/message` (user-sourced only),
 * `assistant/message` (text / reasoning / tool-call blocks), `tool/result`
 * (joined to its owning step by call id). Tool names are canonicalized through
 * DSH_TOOL_MAP; every other row type is ignored.
 */
export function normalizeDsh(
  raw: string,
  version: string,
  _context?: AtifNormalizationContext,
  onMalformedLine?: (line: number, message: string) => void,
): AtifTrajectory {
  const rows: DshRow[] = [];
  for (const [index, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) rows.push(parsed as DshRow);
    } catch {
      onMalformedLine?.(index + 1, 'invalid JSONL row');
    }
  }

  const session = rows.find((row) => row['type'] === 'session');
  if (session === undefined) {
    throw new Error('dsh: session header is missing');
  }

  let model: string | undefined;
  for (const row of rows) {
    if (row['type'] !== 'assistant/message' || !isRecord(row['data'])) continue;
    const message = row['data']['message'];
    if (!isRecord(message)) continue;
    const source = message['source'];
    if (isRecord(source) && typeof source['model'] === 'string') {
      model = source['model'];
      break;
    }
  }

  const steps: AtifStep[] = [];
  const callIndex = new Map<string, AtifStep>();
  const push = (step: AtifStep): AtifStep => {
    steps.push(step);
    return step;
  };

  for (const row of rows) {
    const type = row['type'];
    const data = isRecord(row['data']) ? row['data'] : {};
    const timestamp = isoTimestamp(row['time']);

    if (type === 'user/message') {
      const source = data['source'];
      if (!isRecord(source) || source['kind'] !== 'user') continue;
      const message = textOf(data['content'], 'text');
      if (message === '') continue;
      const step: AtifStep = {
        step_id: steps.length + 1,
        source: 'user',
        message,
      };
      if (timestamp !== undefined) step.timestamp = timestamp;
      push(step);
      continue;
    }

    if (type !== 'assistant/message') continue;
    const message = isRecord(data['message']) ? data['message'] : {};
    const source = isRecord(message['source']) ? message['source'] : {};
    const content = message['content'];

    const step: AtifStep = { step_id: steps.length + 1, source: 'agent' };
    if (timestamp !== undefined) step.timestamp = timestamp;
    const stepModel =
      typeof source['model'] === 'string' ? source['model'] : model;
    if (stepModel !== undefined) step.model_name = stepModel;

    const text = textOf(content, 'text');
    if (text !== '') step.message = text;
    const reasoning = textOf(content, 'reasoning');
    if (reasoning !== '') step.reasoning_content = reasoning;
    const metrics = usageMetrics(data['usage']);
    if (metrics !== undefined) step.metrics = metrics;

    const calls: AtifToolCall[] = [];
    for (const block of blocksOf(content)) {
      const call = toolCallOf(block);
      if (call !== undefined) calls.push(call);
    }
    if (calls.length > 0) step.tool_calls = calls;

    const pushed = push(step);
    for (const call of calls) callIndex.set(call.tool_call_id, pushed);
  }

  for (const row of rows) {
    if (row['type'] !== 'tool/result') continue;
    const data = isRecord(row['data']) ? row['data'] : {};
    const message = isRecord(data['message']) ? data['message'] : {};
    const source = isRecord(data['source']) ? data['source'] : {};
    const callId = data['toolCallId'] ?? source['callId'];
    if (typeof callId !== 'string') continue;
    const owner = callIndex.get(callId);
    if (owner === undefined) continue;
    const result: AtifObservationResult = { source_call_id: callId };
    const content = observationText(message['content']);
    if (content !== undefined) result.content = content;
    owner.observation ??= { results: [] };
    owner.observation.results.push(result);
  }

  if (steps.length === 0) {
    steps.push({ step_id: 1, source: 'user', message: '' });
  }

  const agent: AtifAgent = { name: 'dsh', version };
  if (model !== undefined) agent.model_name = model;
  if (typeof session['cwd'] === 'string') {
    agent.extra = { cwd: session['cwd'] };
  }

  const trajectory: AtifTrajectory = {
    schema_version: ATIF_SCHEMA_VERSION,
    agent,
    steps,
  };
  if (typeof session['id'] === 'string') {
    trajectory.session_id = session['id'];
  }

  const result = validateTrajectory(trajectory);
  if (!result.ok) {
    throw new Error(
      `normalizeDsh produced invalid ATIF: ${result.errors.join('; ')}`,
    );
  }
  return trajectory;
}
