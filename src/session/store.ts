import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionSnapshot } from '../types/session.js';

export class SqliteSessionStore {
  private readonly db: DatabaseSync;
  private readonly upsertStmt;
  private readonly selectAllStmt;
  private readonly selectOneStmt;
  private readonly deleteStmt;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.upsertStmt = this.db.prepare(
      `INSERT INTO sessions (session_id, snapshot_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         snapshot_json = excluded.snapshot_json,
         updated_at = excluded.updated_at`
    );
    this.selectAllStmt = this.db.prepare(`SELECT session_id, snapshot_json FROM sessions`);
    this.selectOneStmt = this.db.prepare(`SELECT snapshot_json FROM sessions WHERE session_id = ?`);
    this.deleteStmt = this.db.prepare(`DELETE FROM sessions WHERE session_id = ?`);
  }

  /**
   * Atomically persists a session snapshot inside an IMMEDIATE SQLite transaction.
   */
  public saveSession(snapshot: SessionSnapshot): void {
    const payload = JSON.stringify(snapshot);
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.upsertStmt.run(snapshot.session_id, payload, now);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  public loadSession(sessionId: string): SessionSnapshot | null {
    const row = this.selectOneStmt.get(sessionId) as { snapshot_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.snapshot_json) as SessionSnapshot;
  }

  public loadAllSessions(): SessionSnapshot[] {
    const rows = this.selectAllStmt.all() as Array<{ session_id: string; snapshot_json: string }>;
    return rows.map((r) => JSON.parse(r.snapshot_json) as SessionSnapshot);
  }

  public deleteSession(sessionId: string): void {
    this.deleteStmt.run(sessionId);
  }

  public close(): void {
    this.db.close();
  }
}
