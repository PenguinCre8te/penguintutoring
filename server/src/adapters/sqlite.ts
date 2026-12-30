import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { Whiteboard, SessionState } from '@penguin/shared';
import type { DocumentStore } from './interfaces';
export class SQLiteStore implements DocumentStore {
  private db: Database.Database;
  constructor(path: string) { this.db = new Database(path); this.db.pragma('journal_mode = WAL'); this.db.exec('CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL)'); }
  list(owner: string): Whiteboard[] { return (this.db.prepare('SELECT data FROM boards WHERE owner = ?').all(owner) as {data:string}[]).map(row => JSON.parse(row.data)); }
  get(id: string): Whiteboard | undefined { const row = this.db.prepare('SELECT data FROM boards WHERE id = ?').get(id) as {data:string} | undefined; return row && JSON.parse(row.data); }
  put(board: Whiteboard) { board.updatedAt = new Date().toISOString(); this.db.prepare('INSERT OR REPLACE INTO boards VALUES (?, ?, ?)').run(board.id, board.ownerId, JSON.stringify(board)); }
  delete(id: string) { this.db.prepare('DELETE FROM boards WHERE id = ?').run(id); }
  clone(board: Whiteboard): Whiteboard { const copy = structuredClone(board); copy.id = randomUUID(); copy.title += ' (copy)'; copy.createdAt = copy.updatedAt = new Date().toISOString(); for (const page of copy.pages) { page.id = randomUUID(); for (const image of page.images) image.id = randomUUID(); for (const stroke of page.strokes) stroke.id = randomUUID(); } this.put(copy); return copy; }
  getSession(id: string): SessionState | undefined { const row = this.db.prepare('SELECT data FROM sessions WHERE id = ?').get(id) as {data:string} | undefined; return row && JSON.parse(row.data); }
  putSession(session: SessionState) { this.db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, ?)').run(session.id, JSON.stringify(session)); }
  listSessions(owner: string): SessionState[] { return (this.db.prepare('SELECT data FROM sessions').all() as {data:string}[]).map(row => JSON.parse(row.data) as SessionState).filter(session => session.ownerId === owner); }
  deleteSession(id: string) { this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id); }
}
