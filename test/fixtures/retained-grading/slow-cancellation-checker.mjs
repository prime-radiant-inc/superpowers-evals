#!/usr/bin/env bun

// biome-ignore lint/style/noProcessEnv: the executable protocol passes its input through this environment variable.
const inputPath = process.env.QUORUM_CHECK_INPUT;
if (!inputPath) {
  process.stderr.write('QUORUM_CHECK_INPUT is required\n');
  process.exit(2);
}

const input = JSON.parse(await Bun.file(inputPath).text());
await Bun.write(
  'ready.json',
  `${JSON.stringify({
    schema_version: 1,
    invocation_id: input.invocation_id,
    check_id: input.check_id,
    ready_at_ms: Date.now(),
  })}\n`,
);

// Keep the fixture bounded on its own while leaving ordinary process-group
// ownership and cancellation to quorum's executable adapter.
const stopAt = Math.min(input.deadline_at_ms, Date.now() + 60_000);
while (Date.now() < stopAt) await Bun.sleep(20);

process.stdout.write(
  `${JSON.stringify({
    schema_version: 1,
    invocation_id: input.invocation_id,
    check_id: input.check_id,
    criteria: input.criteria.map((criterion) => ({
      criterion_id: criterion.criterion_id,
      verdict: 'pass',
      observation: 'The bounded slow fixture reached its deadline.',
      basis: 'The readiness artifact was written before waiting.',
      limitations: '',
      evidence: [{ kind: 'artifact', path: 'ready.json' }],
    })),
  })}\n`,
);
