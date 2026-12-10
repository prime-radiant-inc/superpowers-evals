import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flattenToolCalls } from '../src/atif/project.ts';
import { validateTrajectory } from '../src/atif/validate.ts';
import { normalizeDsh } from '../src/normalize/dsh.ts';

// A real DSH 0.2.2-rc.5 headless session (the `dsh-bootstrap` scenario run),
// trimmed to the row vocabulary normalizeDsh reads and scrubbed of host paths,
// the operator's username, session ids and call ids. It carries only the public
// template repo's files plus the scenario's NOTES.md. Ground truth: it must
// validate as ATIF v1.7 and surface the canonical tool names the transcript
// detectors match.
const REAL_FIXTURE = join(
  import.meta.dir,
  'fixtures',
  'dsh-real-session.jsonl',
);

function assistantRow(content: unknown[], usage?: unknown): string {
  return JSON.stringify({
    type: 'assistant/message',
    time: 1_790_000_000_000,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        source: { kind: 'model', provider: 'quorum-comate', model: 'm' },
        content,
      },
      ...(usage === undefined ? {} : { usage }),
    },
  });
}

function toolCall(id: string, name: string, args: unknown): unknown {
  return {
    type: 'tool-call',
    id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  };
}

const SESSION = JSON.stringify({
  type: 'session',
  version: 4,
  id: 'session-fixture',
  cwd: '/work',
});

test('normalizeDsh accepts a real DSH session and validates as v1.7', () => {
  const traj = normalizeDsh(readFileSync(REAL_FIXTURE, 'utf8'), '0.2.2-rc.5');

  expect(traj.schema_version).toBe('ATIF-v1.7');
  expect(traj.agent.name).toBe('dsh');
  expect(validateTrajectory(traj).ok).toBe(true);
  expect(traj.session_id).toBe('session-fixture');
});

test('normalizeDsh canonicalizes lowercase DSH tool names on a real session', () => {
  const calls = flattenToolCalls(
    normalizeDsh(readFileSync(REAL_FIXTURE, 'utf8'), 'unknown'),
  );

  const counts = new Map<string, number>();
  for (const call of calls) {
    counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
  }
  expect(counts.get('Bash')).toBe(4);
  expect(counts.get('Read')).toBe(5);
  expect(counts.get('Write')).toBe(1);
  // No raw lowercase name leaks past the normalizer.
  expect(calls.some((c) => c.tool === 'bash')).toBe(false);
  expect(calls.some((c) => c.tool === 'read')).toBe(false);
  expect(calls.some((c) => c.tool === 'write')).toBe(false);
});

test('the real fixture carries no host path or real identifier', () => {
  const raw = readFileSync(REAL_FIXTURE, 'utf8');
  // The fixture ships in the repo, so it must not carry the operator's machine:
  // no absolute home path, no unscrubbed session/call id, and every recorded
  // cwd is the placeholder the scrub wrote.
  expect(raw).not.toContain('/Users/');
  expect(raw).not.toMatch(/session-[0-9a-f]{8}-/);
  expect(raw).not.toMatch(/call_00_[0-9a-z]{20}/);
  for (const row of raw.split('\n')) {
    if (!row.trim()) continue;
    const parsed = JSON.parse(row) as { cwd?: unknown };
    if (typeof parsed.cwd === 'string') {
      expect(parsed.cwd.startsWith('/work/')).toBe(true);
    }
  }
  // The `ls -la` owner column was rewritten to the placeholder too.
  expect(raw).toContain(' user  staff ');
});

test('normalizeDsh maps skill -> Skill and renames its name arg to skill', () => {
  const raw = [
    SESSION,
    assistantRow([
      toolCall('c1', 'skill', { name: 'superpowers:writing-plans' }),
    ]),
  ].join('\n');
  const calls = flattenToolCalls(normalizeDsh(raw, 'unknown'));

  const skill = calls.find((c) => c.tool === 'Skill');
  expect(skill).toBeDefined();
  expect(skill?.args['skill']).toBe('superpowers:writing-plans');
  // name is renamed, not duplicated.
  expect(skill?.args['name']).toBeUndefined();
});

test('normalizeDsh keeps an existing skill arg key untouched', () => {
  const raw = [
    SESSION,
    assistantRow([toolCall('c1', 'skill', { skill: 'already-canonical' })]),
  ].join('\n');

  const skill = flattenToolCalls(normalizeDsh(raw, 'unknown')).find(
    (c) => c.tool === 'Skill',
  );
  expect(skill?.args['skill']).toBe('already-canonical');
});

test('normalizeDsh maps subagent and subagent_fork -> Agent with a prompt arg', () => {
  const raw = [
    SESSION,
    assistantRow([
      toolCall('c1', 'subagent', { description: 'd', prompt: 'do the thing' }),
      toolCall('c2', 'subagent_fork', { description: 'e', prompt: 'fork it' }),
    ]),
  ].join('\n');
  const calls = flattenToolCalls(normalizeDsh(raw, 'unknown'));

  const agents = calls.filter((c) => c.tool === 'Agent');
  expect(agents.length).toBe(2);
  expect(agents.map((a) => a.args['prompt'])).toEqual([
    'do the thing',
    'fork it',
  ]);
});

test('normalizeDsh passes unmapped DSH tools through unchanged', () => {
  const raw = [
    SESSION,
    assistantRow([
      toolCall('c1', 'job_output', { job_id: 'j1' }),
      toolCall('c2', 'todo_write', { todos: [] }),
      toolCall('c3', 'web_fetch', { url: 'https://example.com' }),
    ]),
  ].join('\n');
  const tools = flattenToolCalls(normalizeDsh(raw, 'unknown')).map(
    (c) => c.tool,
  );

  expect(tools).toEqual(['job_output', 'todo_write', 'web_fetch']);
});

test('normalizeDsh attaches a tool result to its owning step', () => {
  const raw = [
    SESSION,
    assistantRow([toolCall('c1', 'bash', { command: 'ls' })]),
    JSON.stringify({
      type: 'tool/result',
      time: 1_790_000_000_001,
      data: {
        toolCallId: 'c1',
        message: { role: 'tool', content: [{ type: 'text', text: 'a.txt' }] },
      },
    }),
  ].join('\n');
  const traj = normalizeDsh(raw, 'unknown');

  const owner = traj.steps.find((s) => s.tool_calls !== undefined);
  expect(owner?.observation?.results[0]?.source_call_id).toBe('c1');
  expect(owner?.observation?.results[0]?.content).toBe('a.txt');
});

test('normalizeDsh drops a tool result whose call id has no owning step', () => {
  const raw = [
    SESSION,
    assistantRow([toolCall('c1', 'bash', { command: 'ls' })]),
    JSON.stringify({
      type: 'tool/result',
      time: 1_790_000_000_001,
      data: {
        toolCallId: 'orphan',
        message: { role: 'tool', content: [{ type: 'text', text: 'x' }] },
      },
    }),
  ].join('\n');
  const traj = normalizeDsh(raw, 'unknown');

  const owner = traj.steps.find((s) => s.tool_calls !== undefined);
  expect(owner?.observation).toBeUndefined();
});

test('normalizeDsh records model name and token metrics per step', () => {
  const raw = [
    SESSION,
    assistantRow([toolCall('c1', 'bash', { command: 'ls' })], {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
    }),
  ].join('\n');
  const step = normalizeDsh(raw, 'unknown').steps[0];

  expect(step?.model_name).toBe('m');
  expect(step?.metrics).toEqual({
    prompt_tokens: 100,
    completion_tokens: 20,
    cached_tokens: 5,
  });
});

test('normalizeDsh keeps only user-sourced messages as user steps', () => {
  const raw = [
    SESSION,
    JSON.stringify({
      type: 'user/message',
      time: 1_790_000_000_000,
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'real request' }],
      },
    }),
    JSON.stringify({
      type: 'user/message',
      time: 1_790_000_000_001,
      data: {
        source: { kind: 'runtime-context', form: 'snapshot' },
        content: [{ type: 'text', text: 'system reminder' }],
      },
    }),
  ].join('\n');
  const traj = normalizeDsh(raw, 'unknown');

  expect(traj.steps.length).toBe(1);
  expect(traj.steps[0]?.source).toBe('user');
  expect(traj.steps[0]?.message).toBe('real request');
});

test('normalizeDsh reports malformed lines without dropping the session', () => {
  const raw = [SESSION, 'not json{', assistantRow([])].join('\n');
  const malformed: Array<[number, string]> = [];

  const traj = normalizeDsh(raw, 'unknown', undefined, (line, message) => {
    malformed.push([line, message]);
  });

  expect(malformed.length).toBe(1);
  expect(malformed[0]?.[0]).toBe(2);
  expect(traj.session_id).toBe('session-fixture');
});

test('normalizeDsh fails closed when the session header is missing', () => {
  expect(() => normalizeDsh(assistantRow([]), 'unknown')).toThrow(
    /session header is missing/,
  );
});

test('normalizeDsh keeps a tool-less assistant answer as its own step', () => {
  const raw = [SESSION, assistantRow([{ type: 'text', text: 'done' }])].join(
    '\n',
  );
  const traj = normalizeDsh(raw, 'unknown');

  expect(traj.steps.length).toBe(1);
  expect(traj.steps[0]?.source).toBe('agent');
  expect(traj.steps[0]?.message).toBe('done');
  expect(traj.steps[0]?.tool_calls).toBeUndefined();
});
