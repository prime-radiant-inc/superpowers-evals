import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireLock,
  inspectLock,
  reclaimStoppedRunLock,
  updateLockRefs,
  withMutationLocks,
} from '../src/appliance/locks.ts';
import type { LoadedApplianceConfig } from '../src/appliance/types.ts';

function loaded(
  // Canonical (realpath) root: the boundary validates every absolute
  // path component no-follow; macOS tmpdir traverses the /var symlink.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-locks-'))),
): LoadedApplianceConfig {
  mkdirSync(join(root, 'state/locks'), { recursive: true });
  return {
    configPath: join(root, 'appliance.json'),
    config: {
      root,
      live_spend_lock: join(root, 'live-spend.lock.d'),
      evals: { path: join(root, 'evals'), remote: 'origin', ref: 'main' },
      superpowers: { path: join(root, 'superpowers'), remote: 'origin' },
      gauntlet: { path: join(root, 'gauntlet'), remote: 'origin', ref: 'main' },
      credential_bundle: {
        name: 'blessed',
        path: join(root, 'credentials/blessed'),
      },
      container: {
        name: 'quorum-appliance',
        results_root: join(root, 'evals/results'),
      },
    },
    bundle: {
      bundle_id: 'blessed-2026-06-18-a',
      rotated_at: '2026-06-18T00:00:00Z',
      providers: [],
      note: 'test',
    },
    paths: {
      jobs: join(root, 'state/jobs'),
      locks: join(root, 'state/locks'),
      provenance: join(root, 'state/provenance'),
    },
  };
}

describe('appliance locks', () => {
  test('withMutationLocks acquires run.lock before sync.lock and releases both', async () => {
    const cfg = loaded();
    const seen: string[] = [];

    await withMutationLocks(cfg, 'job-1', 'prepare', async () => {
      seen.push(
        JSON.parse(
          readFileSync(join(cfg.paths.locks, 'run.lock/lock.json'), 'utf8'),
        ).name,
      );
      seen.push(
        JSON.parse(
          readFileSync(join(cfg.paths.locks, 'sync.lock/lock.json'), 'utf8'),
        ).name,
      );
    });

    expect(seen).toEqual(['run.lock', 'sync.lock']);
    expect(existsSync(join(cfg.paths.locks, 'run.lock'))).toBe(false);
    expect(existsSync(join(cfg.paths.locks, 'sync.lock'))).toBe(false);
  });

  test('settlement failure retains the lifecycle fence for a later admission', async () => {
    const cfg = loaded();

    await expect(
      withMutationLocks(
        cfg,
        'job-unsettled',
        'grade',
        async () => undefined,
        () => {
          throw new Error('captured container removal unresolved');
        },
      ),
    ).rejects.toThrow('captured container removal unresolved');

    expect(inspectLock(join(cfg.paths.locks, 'run.lock')).state).toBe('active');
    expect(() =>
      acquireLock({
        loaded: cfg,
        name: 'run.lock',
        jobId: 'job-next',
        command: 'grade',
      }),
    ).toThrow(/run.lock is held by job-unsettled/);
  });

  test('settlement can durably quarantine the shared lease before retaining the fence', async () => {
    const cfg = loaded();
    const liveSpendPath = cfg.config.live_spend_lock!;

    await expect(
      withMutationLocks(
        cfg,
        'job-quarantined',
        'grade',
        async () => undefined,
        (host) => {
          host.quarantine('captured container termination unresolved');
          throw new Error('captured container termination unresolved');
        },
      ),
    ).rejects.toThrow('captured container termination unresolved');

    expect(existsSync(join(liveSpendPath, '.quarantine.json'))).toBe(true);
    expect(existsSync(join(cfg.paths.locks, 'run.lock'))).toBe(true);
    expect(existsSync(join(cfg.paths.locks, 'sync.lock'))).toBe(true);
    expect(
      readFileSync(join(liveSpendPath, '.quarantine.json'), 'utf8'),
    ).toContain('captured container termination unresolved');
  });

  test('existing run.lock fails before sync.lock is created', async () => {
    const cfg = loaded();
    acquireLock({
      loaded: cfg,
      name: 'run.lock',
      jobId: 'other',
      command: 'run-all',
    });

    await expect(
      withMutationLocks(cfg, 'job-2', 'prepare', async () => undefined),
    ).rejects.toThrow(/run.lock is held by other/);
    expect(existsSync(join(cfg.paths.locks, 'sync.lock'))).toBe(false);
  });

  test('acquireLock writes private lock directory and lock record', () => {
    const cfg = loaded();
    const handle = acquireLock({
      loaded: cfg,
      name: 'run.lock',
      jobId: 'job-private',
      command: 'prepare',
    });
    const lockDir = join(cfg.paths.locks, 'run.lock');
    const lockJson = join(lockDir, 'lock.json');

    expect(statSync(lockDir).mode & 0o777).toBe(0o700);
    expect(statSync(lockJson).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(lockJson, 'utf8')).job_id).toBe(
      'job-private',
    );

    handle.release();
  });

  test('release keeps a lock directory whose record changed owners', () => {
    const cfg = loaded();
    const handle = acquireLock({
      loaded: cfg,
      name: 'run.lock',
      jobId: 'job-owner',
      command: 'prepare',
    });
    const lockDir = join(cfg.paths.locks, 'run.lock');
    const record = JSON.parse(readFileSync(join(lockDir, 'lock.json'), 'utf8'));
    writeFileSync(
      join(lockDir, 'lock.json'),
      JSON.stringify({ ...record, job_id: 'job-other' }),
    );

    handle.release();

    expect(existsSync(lockDir)).toBe(true);
  });

  test('updateLockRefs rewrites refs only for the owning lock record', () => {
    const cfg = loaded();
    const handle = acquireLock({
      loaded: cfg,
      name: 'run.lock',
      jobId: 'job-ref',
      command: 'run-all',
    });
    const refs = {
      superpowers_requested_ref: 'feature',
      superpowers_resolved_sha: 'a'.repeat(40),
      evals_ref: 'main',
      evals_resolved_sha: 'b'.repeat(40),
      gauntlet_ref: 'main',
      gauntlet_built_sha: 'c'.repeat(40),
    };

    updateLockRefs(handle, refs);

    expect(
      JSON.parse(
        readFileSync(join(cfg.paths.locks, 'run.lock/lock.json'), 'utf8'),
      ).refs,
    ).toEqual(refs);

    const lockDir = join(cfg.paths.locks, 'run.lock');
    const record = JSON.parse(readFileSync(join(lockDir, 'lock.json'), 'utf8'));
    writeFileSync(
      join(lockDir, 'lock.json'),
      JSON.stringify({ ...record, job_id: 'job-other', refs: null }),
    );

    updateLockRefs(handle, refs);

    expect(
      JSON.parse(readFileSync(join(lockDir, 'lock.json'), 'utf8')).refs,
    ).toBeNull();
    handle.release();
  });

  test('inspectLock reports stale when pid is not alive', () => {
    const cfg = loaded();
    const lockDir = join(cfg.paths.locks, 'run.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'lock.json'),
      JSON.stringify({
        name: 'run.lock',
        job_id: 'job-dead',
        host: 'test-host',
        pid: 99999999,
        pgid: 99999999,
        started_at: '2026-06-18T00:00:00.000Z',
        command: 'run-all',
        refs: null,
      }),
    );

    expect(inspectLock(join(cfg.paths.locks, 'run.lock')).state).toBe('stale');
  });
});

// Locks are structural state: the API accepts a state-only loaded config
// carrying no bundle metadata.
test('acquireLock operates on the structural state config', () => {
  const full = loaded();
  const { bundle: _bundle, ...structural } = full;
  const handle = acquireLock({
    loaded: structural,
    name: 'run.lock',
    jobId: 'job-structural',
    command: 'prepare',
  });
  expect(existsSync(handle.path)).toBe(true);
  handle.release();
  expect(existsSync(handle.path)).toBe(false);
});

test('released handle cannot remove a successor with the same job identity', () => {
  const cfg = loaded();
  const args = {
    loaded: cfg,
    name: 'run.lock' as const,
    jobId: 'same',
    command: 'prepare' as const,
  };
  const parent = acquireLock(args);
  parent.release();
  const child = acquireLock(args);
  parent.release();
  expect(existsSync(child.path)).toBe(true);
  updateLockRefs(parent, {
    superpowers_requested_ref: 'stale',
    superpowers_resolved_sha: 'a'.repeat(40),
    evals_ref: 'stale',
    evals_resolved_sha: 'b'.repeat(40),
    gauntlet_ref: 'stale',
    gauntlet_built_sha: 'c'.repeat(40),
  });
  expect(
    JSON.parse(readFileSync(join(child.path, 'lock.json'), 'utf8')).refs,
  ).toBeNull();
  child.release();
});

test('cancellation reclaims only a dead matching campaign run lock', () => {
  const cfg = loaded();
  const dir = join(cfg.paths.locks, 'run.lock');
  mkdirSync(dir);
  const owner = { pid: 99999999, birth: 'old', boot_id: 'old' };
  const record = {
    name: 'run.lock',
    job_id: 'dead',
    host: 'test',
    pid: owner.pid,
    pgid: owner.pid,
    started_at: '2026-09-04T00:00:00.000Z',
    command: 'campaign-run',
    refs: null,
  };
  writeFileSync(join(dir, 'lock.json'), JSON.stringify(record));
  expect(() =>
    reclaimStoppedRunLock(cfg, [{ ...owner, pid: 88888888 }]),
  ).toThrow();
  expect(existsSync(dir)).toBe(true);
  reclaimStoppedRunLock(cfg, [owner]);
  expect(existsSync(dir)).toBe(false);
});

test('current run lock fence refuses a displaced handle before admission', () => {
  const cfg = loaded();
  const lock = acquireLock({
    loaded: cfg,
    name: 'run.lock',
    jobId: 'parent',
    command: 'campaign-run',
  });
  expect(() => lock.assertCurrentOwner()).not.toThrow();
  lock.release();
  expect(() => lock.assertCurrentOwner()).toThrow();
});
