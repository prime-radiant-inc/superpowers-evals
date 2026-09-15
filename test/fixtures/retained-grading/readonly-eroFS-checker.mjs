#!/usr/bin/env bun

import { join } from 'node:path';

// biome-ignore lint/style/noProcessEnv: the executable protocol passes its input through this environment variable.
const inputPath = process.env.QUORUM_CHECK_INPUT;
if (!inputPath) {
  process.stderr.write('QUORUM_CHECK_INPUT is required\n');
  process.exit(2);
}

const input = JSON.parse(await Bun.file(inputPath).text());
const probePath = join(
  input.evidence_root,
  `.quorum-readonly-probe-${process.pid}`,
);
let probeCode = null;
let probeMessage = null;
let probeStatus = 'unknown';
try {
  await Bun.write(probePath, 'quorum read-only probe\n');
  await Bun.file(probePath).delete();
  probeStatus = 'writable';
} catch (error) {
  probeCode = error?.code ?? null;
  probeMessage = error instanceof Error ? error.message : String(error);
  probeStatus = probeCode === 'EROFS' ? 'read-only' : 'refused';
}

await Bun.write(
  'readonly-probe.json',
  `${JSON.stringify({
    schema_version: 1,
    evidence_root: input.evidence_root,
    status: probeStatus,
    code: probeCode,
    message: probeMessage,
  })}\n`,
);

if (probeCode !== 'EROFS') {
  process.stderr.write(
    `expected Linux EROFS from evidence root, got ${probeCode ?? probeStatus}\n`,
  );
  process.exit(23);
}

const evidence = [
  { kind: 'input', path: 'output/review.txt' },
  { kind: 'artifact', path: 'readonly-probe.json' },
];
const criteria = input.criteria.map((criterion) => ({
  criterion_id: criterion.criterion_id,
  verdict: 'pass',
  observation:
    'The checker-visible evidence root rejected a new file with Linux EROFS.',
  basis:
    'The deterministic checker attempted a new-file write and recorded the kernel error in readonly-probe.json.',
  limitations:
    'This transport probe does not assess semantic grading accuracy.',
  evidence,
}));
process.stdout.write(
  `${JSON.stringify({
    schema_version: 1,
    invocation_id: input.invocation_id,
    check_id: input.check_id,
    criteria,
    tags: ['deterministic', 'readonly-evidence'],
    details: { probe: 'EROFS', evidence_root: input.evidence_root },
  })}\n`,
);
