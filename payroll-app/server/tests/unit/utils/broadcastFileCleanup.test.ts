import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { unlink, decrypt } = vi.hoisted(() => ({
  unlink: vi.fn().mockResolvedValue(undefined),
  decrypt: vi.fn((text: string) => text),
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return { ...actual, default: { ...actual.default, promises: { ...actual.promises, unlink } } };
});
vi.mock('../../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/utils/crypto.js', () => ({ decrypt }));

import { cleanupExpiredBroadcastFiles } from '../../../src/utils/fileCleanup.js';

describe('cleanupExpiredBroadcastFiles', () => {
  let db: Database.Database;

  beforeEach(() => {
    vi.clearAllMocks();
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE broadcasts (id INTEGER PRIMARY KEY, message TEXT, expires_at TEXT,
        deleted_at TEXT, files_cleaned_at TEXT);
      CREATE TABLE file_access (filename TEXT, user_id INTEGER);
      INSERT INTO broadcasts (id, message, expires_at) VALUES
        (1, 'x /uploads/old.png', datetime('now', '-1 day')),
        (2, 'x /uploads/live.png', datetime('now', '+1 day'));
      INSERT INTO file_access VALUES ('old.png', 1), ('live.png', 1);
    `);
  });

  it('期限切れだけ掃除し file_access も消して処理済みにする', async () => {
    await cleanupExpiredBroadcastFiles(db);
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT filename FROM file_access').all()).toEqual([
      { filename: 'live.png' },
    ]);
    const row = db.prepare('SELECT files_cleaned_at c FROM broadcasts WHERE id = 1').get() as {
      c: string | null;
    };
    expect(row.c).not.toBeNull();
  });

  it('処理済みの配信は次回から復号しない', async () => {
    await cleanupExpiredBroadcastFiles(db);
    decrypt.mockClear();
    await cleanupExpiredBroadcastFiles(db);
    expect(decrypt).not.toHaveBeenCalled();
  });
});
