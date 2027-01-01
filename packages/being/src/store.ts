import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
export function digest(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
export interface Observation {
  id: string
  event: string
  source: string
  expected: number
  label: string
  detail: string
  status: 'uncertain' | 'verified' | 'claim'
  proof?: string
}
export interface Note extends Omit<Observation, 'event' | 'expected'> {
  revision: number
  at: number
}
export function atomic<T>(db: DatabaseSync, action: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// Conversation text lives in windows. Retracting a fact or changing who may read
// closes them all, so no transcript or summary can bring the old content back.
export function closeWindows(db: DatabaseSync, space: string, session?: string) {
  if (session === undefined) {
    for (const table of ['window_v1', 'sessions_v1', 'session_messages_v1', 'a2a_sessions_v1'])
      db.prepare(`DELETE FROM ${table} WHERE space=?`).run(space)
  } else {
    db.prepare('DELETE FROM window_v1 WHERE space=? AND session=?').run(space, session)
    db.prepare('DELETE FROM session_messages_v1 WHERE space=? AND session=?').run(space, session)
    db.prepare('DELETE FROM sessions_v1 WHERE space=? AND id=?').run(space, session)
    db.prepare('DELETE FROM a2a_sessions_v1 WHERE space=? AND session=?').run(space, session)
  }
}

// Personal Beings are not capped by default. A host can still seed a finite
// interactive allowance to enforce a local output-token limit.
export const DEFAULT_INTERACTIVE_ALLOWANCE: number | null = null
export interface OwnerScope {
  tenant: string
  owner: string
  id: string
}
export interface Identity {
  name: string
  gender: string
  persona: string
}
export function text(value: string, limit = 128, optional = false) {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.length > limit ||
    (!optional && !value.trim())
  )
    throw Error('INVALID_INPUT')
  return value
}

export function initialize(
  db: DatabaseSync,
  scope: OwnerScope,
  identity: Identity = { name: 'Friday', gender: '', persona: '' },
) {
  const key = JSON.stringify([text(scope.tenant), text(scope.owner), text(scope.id)])
  const name = text(identity.name)
  const gender = text(identity.gender, 128, true)
  const persona = text(identity.persona, 2048, true)
  const version = db.prepare('PRAGMA user_version').get()!.user_version
  if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
    db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE beings(space TEXT PRIMARY KEY, name TEXT, gender TEXT, persona TEXT,
 team INTEGER DEFAULT 0, policy INTEGER DEFAULT 0, revision INTEGER DEFAULT 0) STRICT;
 CREATE TABLE links(space TEXT,id TEXT,target TEXT,PRIMARY KEY(space,id,target)) STRICT;
 CREATE TABLE notes(space TEXT,id TEXT,source TEXT,payload TEXT,revision INTEGER,label TEXT,status TEXT,PRIMARY KEY(space,id)) STRICT;
 CREATE INDEX directory ON notes(space,revision DESC,id,label,status);
 CREATE INDEX sources ON notes(space,source);
 CREATE TABLE events(space TEXT,event TEXT,fingerprint TEXT,revision INTEGER,PRIMARY KEY(space,event)) STRICT;
 CREATE TABLE forgotten(space TEXT,token TEXT,PRIMARY KEY(space,token)) STRICT;
 CREATE TABLE wallets(space TEXT PRIMARY KEY,interactive INTEGER,maintenance INTEGER,pending TEXT) STRICT;
 CREATE TABLE runs(space TEXT,event TEXT,activity TEXT,reserved INTEGER,charged INTEGER,PRIMARY KEY(space,event)) STRICT;
 PRAGMA application_id=1179796039;
 PRAGMA user_version=4;
 COMMIT;`)
  } else if (
    (version !== 1 && version !== 2 && version !== 3 && version !== 4) ||
    db.prepare('PRAGMA application_id').get()!.application_id !== 1179796039
  )
    throw Error('UNSUPPORTED_STORE')
  if (version > 0 && version < 4)
    atomic(db, () => {
      // Earlier schemas seeded finite interactive allowances. Version 4 leaves
      // the interactive wallet unlimited until a host chooses a finite limit.
      db.prepare('UPDATE wallets SET interactive=NULL').run()
      db.exec('PRAGMA user_version=4')
    })
  db.exec(`CREATE TABLE IF NOT EXISTS window_v1(id INTEGER PRIMARY KEY AUTOINCREMENT,space TEXT,session TEXT,audience TEXT,view TEXT,UNIQUE(space,session,audience)) STRICT;
 CREATE TABLE IF NOT EXISTS history_usage_v1(window INTEGER PRIMARY KEY,used INTEGER NOT NULL,room INTEGER NOT NULL,FOREIGN KEY(window) REFERENCES window_v1(id) ON DELETE CASCADE) STRICT;
 CREATE TABLE IF NOT EXISTS message_v1(window INTEGER,id INTEGER,turn INTEGER,role TEXT,tool TEXT,content TEXT,PRIMARY KEY(window,id),FOREIGN KEY(window) REFERENCES window_v1(id) ON DELETE CASCADE) STRICT;
 CREATE TABLE IF NOT EXISTS message_images_v1(window INTEGER,message INTEGER,images TEXT NOT NULL,PRIMARY KEY(window,message),FOREIGN KEY(window,message) REFERENCES message_v1(window,id) ON DELETE CASCADE) STRICT;
 CREATE TABLE IF NOT EXISTS block_v1(window INTEGER,id INTEGER,level INTEGER,first INTEGER,last INTEGER,sources TEXT,tools TEXT,content TEXT,retired INTEGER DEFAULT 0,PRIMARY KEY(window,id),FOREIGN KEY(window) REFERENCES window_v1(id) ON DELETE CASCADE) STRICT;
 CREATE TABLE IF NOT EXISTS sessions_v1(space TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,goal TEXT,participants TEXT NOT NULL,members TEXT NOT NULL,last_message TEXT NOT NULL,unread INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL,next_check_at INTEGER,interest REAL,relevance REAL,updated_at INTEGER NOT NULL,PRIMARY KEY(space,id)) STRICT;
 CREATE TABLE IF NOT EXISTS session_messages_v1(space TEXT NOT NULL,session TEXT NOT NULL,seq INTEGER NOT NULL,id TEXT NOT NULL,sender_id TEXT NOT NULL,sender_name TEXT NOT NULL,sender_kind TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,parts TEXT,at INTEGER NOT NULL,pending INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(space,session,seq),UNIQUE(space,session,id)) STRICT;
 CREATE TABLE IF NOT EXISTS a2a_sessions_v1(space TEXT NOT NULL,principal TEXT NOT NULL,context_id TEXT NOT NULL,access TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(space,principal,context_id,access)) STRICT;`)
  db.prepare('INSERT OR IGNORE INTO beings(space,name,gender,persona) VALUES(?,?,?,?)').run(
    key,
    name,
    gender,
    persona,
  )
  function profile() {
    const row = db
      .prepare('SELECT name,gender,persona,team,policy,revision FROM beings WHERE space=?')
      .get(key)! as unknown as Identity & { team: number; policy: number; revision: number }
    return { ...row, team: row.team === 1 }
  }
  function grant(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw Error('INVALID_INPUT')
    const value = Number(enabled)
    atomic(db, () => {
      const changed = db
        .prepare('UPDATE beings SET team=?,policy=policy+1 WHERE space=? AND team<>?')
        .run(value, key, value)
      if (changed.changes) closeWindows(db, key)
    })
  }
  function notes() {
    return db
      .prepare('SELECT id,label,status,revision FROM notes WHERE space=? ORDER BY revision DESC')
      .all(key) as unknown as Pick<Note, 'id' | 'label' | 'status' | 'revision'>[]
  }
  function evidence(id: string, revision: number): Note {
    const row = db
      .prepare('SELECT payload FROM notes WHERE space=? AND id=? AND revision=?')
      .get(key, id, revision)
    try {
      return JSON.parse(String(row!.payload))
    } catch {
      throw Error('UNAVAILABLE')
    }
  }
  function bump() {
    db.prepare('UPDATE beings SET revision=revision+1 WHERE space=?').run(key)
    return profile().revision
  }
  function tokens(id: string, source: string) {
    return [digest(key, 'id', id), digest(key, 'source', source)] as const
  }
  function record(input: Observation, at: number) {
    const { id, source, status, event, expected, label, detail } = input
    text(id)
    text(source)
    text(event)
    text(label)
    text(detail, 4096)
    if (!['uncertain', 'claim', 'verified'].includes(status)) throw Error('INVALID_INPUT')
    const proof = status === 'verified' ? text(input.proof!) : undefined
    const fingerprint = digest(id, source, status, expected, label, detail, proof)
    return atomic(db, () => {
      if (
        db
          .prepare('SELECT 1 FROM forgotten WHERE space=? AND token IN (?,?)')
          .get(key, ...tokens(id, source))
      )
        throw Error('FORGOTTEN')
      const prior = db.prepare('SELECT * FROM events WHERE space=? AND event=?').get(key, event)
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw Error('EVENT_CONFLICT')
        return Number(prior.revision)
      }
      const old = db
        .prepare('SELECT revision,source FROM notes WHERE space=? AND id=?')
        .get(key, id)
      if ((old?.revision ?? 0) !== expected) throw Error('STALE_REVISION')
      if (old && old.source !== source) throw Error('SOURCE_CHANGED')
      if (old) closeWindows(db, key)
      const revision = bump()
      const note: Note = { id, source, status, label, detail, proof, at, revision }
      db.prepare('INSERT OR REPLACE INTO notes VALUES(?,?,?,?,?,?,?)').run(
        key,
        id,
        source,
        JSON.stringify(note),
        revision,
        label,
        status,
      )
      db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(key, event, fingerprint, revision)
      return revision
    })
  }
  function forget(id: string, expected: number) {
    atomic(db, () => {
      const old = db
        .prepare('SELECT source FROM notes WHERE space=? AND id=? AND revision=?')
        .get(key, id, expected)
      if (!old) throw Error('STALE_REVISION')
      const source = String(old.source)
      for (const sibling of db
        .prepare('SELECT id FROM notes WHERE space=? AND source=?')
        .all(key, source))
        for (const token of tokens(String(sibling.id), source))
          db.prepare('INSERT OR IGNORE INTO forgotten VALUES(?,?)').run(key, token)
      db.prepare(
        'DELETE FROM links WHERE space=? AND id IN (SELECT id FROM notes WHERE space=? AND source=?)',
      ).run(key, key, source)
      db.prepare('DELETE FROM notes WHERE space=? AND source=?').run(key, source)
      closeWindows(db, key)
      bump()
    })
  }
  function link(id: string, target: string, expected: number) {
    atomic(db, () => {
      if (!profile().team) throw Error('TEAM_DENIED')
      if (
        !db
          .prepare('SELECT 1 FROM notes WHERE space=? AND id=? AND revision=?')
          .get(key, id, expected)
      )
        throw Error('STALE_REVISION')
      const added = db.prepare('INSERT OR IGNORE INTO links VALUES(?,?,?)').run(key, id, target)
      if (added.changes) bump()
    })
  }
  function links() {
    return db
      .prepare('SELECT id,target FROM links WHERE space=?')
      .all(key)
      .map((row) => ({
        from: 'private:' + row.id,
        to: 'team:' + row.target,
        space: 'private',
        weight: 1,
      }))
  }
  return { key, profile, grant, record, notes, evidence, forget, link, links }
}
