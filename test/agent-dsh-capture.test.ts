import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DshCaptureError,
  exportDshSessions,
  listDshSessions,
  snapshotDshSessions,
} from '../src/agents/dsh-capture.ts';

function withTempHome(body: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'dsh-capture-'));
  try {
    body(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Write a zstd-compressed session file the way DSH lays it out. */
function writeSession(
  home: string,
  encoded: string,
  id: string,
  rows: object[],
) {
  const dir = join(home, 'sessions', encoded, id);
  mkdirSync(dir, { recursive: true });
  const text = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  writeFileSync(
    join(dir, 'session.v4.jsonl.zstd'),
    Bun.zstdCompressSync(new TextEncoder().encode(text)),
  );
}

const SESSION_ROW = (id: string) => ({
  type: 'session',
  version: 4,
  id,
  cwd: '/work',
});

test('listDshSessions returns an empty list when no sessions directory exists', () => {
  withTempHome((home) => {
    expect(listDshSessions(home)).toEqual([]);
    expect(snapshotDshSessions(home).size).toBe(0);
  });
});

test('listDshSessions finds sessions across encoded-cwd groups, sorted by id', () => {
  withTempHome((home) => {
    writeSession(home, '--work-b--', 'session-b', [SESSION_ROW('session-b')]);
    writeSession(home, '--work-a--', 'session-a', [SESSION_ROW('session-a')]);

    expect(listDshSessions(home).map((s) => s.id)).toEqual([
      'session-a',
      'session-b',
    ]);
  });
});

test('listDshSessions ignores directories without a session file', () => {
  withTempHome((home) => {
    mkdirSync(join(home, 'sessions', '--work--', 'session-empty'), {
      recursive: true,
    });
    writeSession(home, '--work--', 'session-real', [
      SESSION_ROW('session-real'),
    ]);

    expect(listDshSessions(home).map((s) => s.id)).toEqual(['session-real']);
  });
});

test('exportDshSessions decompresses only sessions absent from the snapshot', () => {
  withTempHome((home) => {
    writeSession(home, '--work--', 'session-old', [SESSION_ROW('session-old')]);
    const snapshot = snapshotDshSessions(home);
    writeSession(home, '--work--', 'session-new', [
      SESSION_ROW('session-new'),
      { type: 'user/message', time: 1, data: { content: [] } },
    ]);

    const exportDir = join(home, 'export');
    const exported = exportDshSessions({ dshHome: home, exportDir, snapshot });

    expect(exported.length).toBe(1);
    const outPath = exported[0];
    expect(outPath?.endsWith('session-new.jsonl')).toBe(true);
    const text = readFileSync(outPath as string, 'utf8');
    expect(text.trim().split('\n').length).toBe(2);
    expect(JSON.parse(text.split('\n')[0] as string).id).toBe('session-new');
  });
});

test('exportDshSessions names each export after its session id', () => {
  withTempHome((home) => {
    writeSession(home, '--work--', 'session-1', [SESSION_ROW('session-1')]);
    writeSession(home, '--work--', 'session-2', [SESSION_ROW('session-2')]);

    const exported = exportDshSessions({
      dshHome: home,
      exportDir: join(home, 'export'),
      snapshot: new Set(),
    });

    expect(exported.length).toBe(2);
    // Two sessions never collide on one fixed filename.
    expect(new Set(exported).size).toBe(2);
    expect(exported.some((p) => p.endsWith('session-1.jsonl'))).toBe(true);
    expect(exported.some((p) => p.endsWith('session-2.jsonl'))).toBe(true);
  });
});

test('exportDshSessions writes a manifest recording the diff', () => {
  withTempHome((home) => {
    writeSession(home, '--work--', 'session-old', [SESSION_ROW('session-old')]);
    const snapshot = snapshotDshSessions(home);
    writeSession(home, '--work--', 'session-new', [SESSION_ROW('session-new')]);

    const exportDir = join(home, 'export');
    exportDshSessions({ dshHome: home, exportDir, snapshot });

    const manifest = JSON.parse(
      readFileSync(join(exportDir, 'dsh-session-export-manifest.json'), 'utf8'),
    );
    expect(manifest.matched_ids).toEqual(['session-new']);
    expect(manifest.skipped_existing_ids).toEqual(['session-old']);
    expect(manifest.exports.length).toBe(1);
  });
});

test('exportDshSessions returns nothing when no session is new', () => {
  withTempHome((home) => {
    writeSession(home, '--work--', 'session-a', [SESSION_ROW('session-a')]);
    const snapshot = snapshotDshSessions(home);

    expect(
      exportDshSessions({
        dshHome: home,
        exportDir: join(home, 'export'),
        snapshot,
      }),
    ).toEqual([]);
  });
});

test('exportDshSessions raises DshCaptureError on an undecodable session', () => {
  withTempHome((home) => {
    const dir = join(home, 'sessions', '--work--', 'session-broken');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), 'not zstd bytes');

    expect(() =>
      exportDshSessions({
        dshHome: home,
        exportDir: join(home, 'export'),
        snapshot: new Set(),
      }),
    ).toThrow(DshCaptureError);
  });
});
