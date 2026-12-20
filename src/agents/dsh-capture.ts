// DSH session capture/export from isolated per-run state.
//
// DSH stores every session as a zstd-compressed JSONL file under
// <dshHome>/sessions/<encoded-cwd>/<session-id>/session.v4.jsonl.zstd, so the
// generic snapshot/diff capture path cannot read it directly: the compressed
// bytes are not JSONL. This module decompresses each NEW session into the
// file-diffed session-log dir as `<session-id>.jsonl` plus an export manifest,
// mirroring the architecture of opencode-capture.ts / hermes-capture.ts.
//
// The session id is the directory name, so the exported filename carries it and
// a multi-turn run's later sessions never overwrite an earlier one.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class DshCaptureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DshCaptureError';
  }
}

const SESSION_FILE = 'session.v4.jsonl.zstd';

interface DshSession {
  readonly id: string;
  readonly path: string;
}

/** Every session directory under `<dshHome>/sessions`, sorted by id.
 *  A session directory is identified by holding `session.v4.jsonl.zstd`; the
 *  parent directory name is the session id. */
export function listDshSessions(dshHome: string): DshSession[] {
  const root = join(dshHome, 'sessions');
  let encodedDirs: string[];
  try {
    encodedDirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const sessions: DshSession[] = [];
  for (const encoded of encodedDirs) {
    const group = join(root, encoded);
    let ids: string[];
    try {
      ids = readdirSync(group, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const id of ids) {
      const path = join(group, id, SESSION_FILE);
      try {
        readFileSync(path).subarray(0, 1);
      } catch {
        continue;
      }
      sessions.push({ id, path });
    }
  }
  return sessions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The session ids present before the run, so the post-run export can diff. */
export function snapshotDshSessions(dshHome: string): Set<string> {
  return new Set(listDshSessions(dshHome).map((session) => session.id));
}

/** Decompress every session absent from `snapshot` into `exportDir` as
 *  `<id>.jsonl`, and write an export manifest. Returns the exported paths. */
export function exportDshSessions(opts: {
  dshHome: string;
  exportDir: string;
  snapshot: Set<string>;
}): string[] {
  const { dshHome, exportDir, snapshot } = opts;
  mkdirSync(exportDir, { recursive: true });

  const all = listDshSessions(dshHome);
  const newSessions = all.filter((session) => !snapshot.has(session.id));

  const exported: string[] = [];
  const manifest: Record<string, unknown> = {
    all_ids: all.map((session) => session.id),
    snapshot_ids: [...snapshot].sort(),
    matched_ids: newSessions.map((session) => session.id),
    skipped_existing_ids: all
      .filter((session) => snapshot.has(session.id))
      .map((session) => session.id),
    exports: [] as unknown[],
  };

  for (const session of newSessions) {
    let text: string;
    try {
      text = new TextDecoder().decode(
        Bun.zstdDecompressSync(readFileSync(session.path)),
      );
    } catch (error) {
      throw new DshCaptureError(
        `cannot decompress DSH session ${session.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const outPath = join(exportDir, `${session.id}.jsonl`);
    writeFileSync(outPath, text);
    (manifest['exports'] as unknown[]).push({
      id: session.id,
      source: session.path,
      path: outPath,
    });
    exported.push(outPath);
  }

  writeFileSync(
    join(exportDir, 'dsh-session-export-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  return exported;
}
