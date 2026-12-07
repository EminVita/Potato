import Database from 'better-sqlite3'
import { parentPort, workerData } from 'node:worker_threads'
import type { InlineAnnotationThread, Message, ReadonlySessionSnapshot } from '../../shared/protocol'
import type { StorageEvent, WorkerReply, WorkerRequest } from './protocol'
import type { StoredChangeReview } from '../core/change-review/change-journal'

if (!parentPort) throw new Error('SQLite must run in its worker')
const port = parentPort
const db = new Database(workerData as string)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS history_memory (session_id TEXT PRIMARY KEY REFERENCES sessions(id), body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS change_reviews (
    session_id TEXT NOT NULL REFERENCES sessions(id), workspace TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (session_id, workspace)
  );
  CREATE TABLE IF NOT EXISTS messages (
    session_id TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL,
    revision INTEGER NOT NULL, position INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (session_id, id)
  );
  CREATE INDEX IF NOT EXISTS message_order ON messages(session_id, revision, position);
  CREATE TABLE IF NOT EXISTS model_usage (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, body TEXT NOT NULL,
    FOREIGN KEY (session_id, turn_id) REFERENCES messages(session_id, id)
  );
  CREATE INDEX IF NOT EXISTS usage_session ON model_usage(session_id);
  CREATE TABLE IF NOT EXISTS inline_threads (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, target_id TEXT NOT NULL, body TEXT NOT NULL,
    FOREIGN KEY (session_id, target_id) REFERENCES messages(session_id, id)
  );
  CREATE INDEX IF NOT EXISTS inline_session ON inline_threads(session_id);
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
    revision INTEGER NOT NULL, body TEXT NOT NULL
  );
`)

const insertEvent = db.prepare('INSERT INTO events(session_id, revision, body) VALUES (?, ?, ?)')
const create = db.transaction((id: string): ReadonlySessionSnapshot => {
  db.prepare('INSERT INTO sessions VALUES (?, 0)').run(id)
  insertEvent.run(id, 0, '[]')
  return { sessionId: id, revision: 0, messages: [] }
})
const commit = db.transaction((id: string, revision: number, messages: readonly Message[]) => {
  const changed = db.prepare('UPDATE sessions SET revision = ? WHERE id = ? AND revision = ?')
    .run(revision, id, revision - 1)
  if (changed.changes !== 1) throw new Error('Session revision conflict')
  const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)')
  messages.forEach((message, position) => insert.run(id, message.id, revision, position, JSON.stringify(message)))
  insertEvent.run(id, revision, JSON.stringify(messages))
  return null
})

function execute(request: WorkerRequest) {
  switch (request.operation) {
    case 'memoryGet': {
      const row = db.prepare<[string], {body: string}>('SELECT body FROM history_memory WHERE session_id=?').get(request.args[0])
      return row ? JSON.parse(row.body) : null
    }
    case 'memorySave':
      db.prepare('INSERT INTO history_memory VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET body=excluded.body').run(request.args[0], JSON.stringify(request.args[1]))
      return null
    case 'usageSave': {
      const [row] = request.args
      const parent = db.prepare<[string], { session_id: string }>('SELECT session_id FROM messages WHERE id = ?').get(row.turnId)
      if (!parent) throw new Error('找不到用量记录所属的对话。')
      db.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').run(row.id, parent.session_id, row.turnId, JSON.stringify(row))
      return parent.session_id
    }
    case 'usageList':
      return db.prepare<[string], { body: string }>('SELECT body FROM model_usage WHERE session_id = ? ORDER BY rowid')
        .all(request.args[0]).map(row => JSON.parse(row.body))
    case 'reviewList':
      return db.prepare<[], { sessionId: string; body: string }>(
        'SELECT session_id AS sessionId, body FROM change_reviews',
      ).all().map(({ sessionId, body }) => ({ sessionId, review: JSON.parse(body) as StoredChangeReview }))
    case 'reviewSave': {
      const [sessionId, review] = request.args
      db.prepare(`
        INSERT INTO change_reviews VALUES (?, ?, ?)
        ON CONFLICT(session_id, workspace) DO UPDATE SET body = excluded.body
      `).run(sessionId, review.workspace, JSON.stringify(review))
      return null
    }
    case 'inlineList':
      return db.prepare<[string], { body: string }>(
        'SELECT body FROM inline_threads WHERE session_id = ? ORDER BY rowid',
      ).all(...request.args).map(row => JSON.parse(row.body) as InlineAnnotationThread)
    case 'inlineSave': {
      const [thread] = request.args
      db.prepare(`
        INSERT INTO inline_threads VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET target_id = excluded.target_id, body = excluded.body
      `).run(thread.id, thread.sessionId, thread.targetMessageId, JSON.stringify(thread))
      return null
    }
    case 'inlineDelete':
      db.prepare('DELETE FROM inline_threads WHERE id = ?').run(...request.args)
      return null
    case 'create': return create(...request.args)
    case 'commit': return commit(...request.args)
    case 'list': {
      const sessions = db.prepare<[], { id: string; revision: number }>('SELECT * FROM sessions ORDER BY rowid DESC').all()
      const messages = db.prepare<[string], { body: string }>(
        'SELECT body FROM messages WHERE session_id = ? ORDER BY revision, position')
      return sessions.map(({ id, revision }) => ({
        sessionId: id, revision, messages: messages.all(id).map(row => JSON.parse(row.body) as Message),
      }))
    }
    case 'lastSequence':
      return db.prepare<[], { seq: number }>('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()!.seq
    case 'events':
      return db.prepare<[number, number], Omit<StorageEvent, 'messages'> & { body: string }>(`
        SELECT seq, session_id AS sessionId, revision, body FROM events
        WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 256
      `).all(...request.args).map(({ body, ...event }) => ({ ...event, messages: JSON.parse(body) as Message[] }))
    case 'smoke': return db.prepare<[], { ok: number }>('SELECT 1 AS ok').get()!.ok
  }
}

port.on('message', (request: WorkerRequest) => {
  let reply: WorkerReply
  try {
    reply = { id: request.id, ok: true, result: execute(request) }
  } catch (error) {
    reply = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  port.postMessage(reply)
})
