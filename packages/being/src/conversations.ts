import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic, digest, text } from './store.js'

export type SessionKind = 'human' | 'a2a' | 'group'
export type SessionStatus = 'idle' | 'running' | 'stopped'
export type ActorKind = 'human' | 'agent'
export type MemberRole = 'participant' | 'observer'

export interface Actor {
  kind: ActorKind
  id: string
  name: string
  principalId: string
}
export interface SessionMember {
  actorId: string
  role: MemberRole
}
export interface SessionSchedule {
  nextCheckAt?: number
  interest?: number
  relevance?: number
}
export interface SessionSummary {
  id: string
  kind: SessionKind
  title: string
  goal?: string
  participants: Actor[]
  members: SessionMember[]
  lastMessage: string
  /** Who the last message is addressed to, when known. */
  to?: string
  unread: number
  status: SessionStatus
  updatedAt: number
  nextCheckAt?: number
  interest?: number
  relevance?: number
  schedule?: SessionSchedule
}
export interface SessionMessage {
  id: string
  senderId: string
  senderName: string
  senderKind: ActorKind
  role: 'user' | 'assistant' | 'tool'
  text: string
  parts?: unknown[]
  /** Addressed actor id or 'owner'. */
  to?: string
  at: number
}
export interface SessionInit {
  kind: SessionKind
  title: string
  goal?: string
  participants: Actor[]
  members: SessionMember[]
  nextCheckAt?: number
  interest?: number
  relevance?: number
}
export interface RecordInput {
  senderId: string
  senderName: string
  senderKind: ActorKind
  role: SessionMessage['role']
  text: string
  parts?: unknown[]
  to?: string
  pending?: true
}
export interface ContactLike {
  id?: string
  name: string
  kind: ActorKind
  owner?: boolean
}

const schema = `
CREATE TABLE IF NOT EXISTS sessions_v1(
 space TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, goal TEXT,
 participants TEXT NOT NULL, members TEXT NOT NULL, last_message TEXT NOT NULL,
 unread INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, next_check_at INTEGER,
 interest REAL, relevance REAL, updated_at INTEGER NOT NULL, PRIMARY KEY(space,id)
) STRICT;
CREATE TABLE IF NOT EXISTS session_messages_v1(
 space TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
 sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, sender_kind TEXT NOT NULL, role TEXT NOT NULL,
 text TEXT NOT NULL, parts TEXT, to_actor TEXT, at INTEGER NOT NULL, pending INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(space,session,seq), UNIQUE(space,session,id)
) STRICT;
CREATE TABLE IF NOT EXISTS a2a_sessions_v1(
 space TEXT NOT NULL, principal TEXT NOT NULL, context_id TEXT NOT NULL, access TEXT NOT NULL,
 session TEXT NOT NULL, PRIMARY KEY(space,principal,context_id,access)
) STRICT;`

/** Build the actors and roles for a conversation with this Being. */
export function conversationMeta(
  beingName: string,
  contact?: ContactLike,
): Pick<SessionInit, 'kind' | 'title' | 'participants' | 'members'> {
  const being: Actor = { kind: 'agent', id: beingName, name: beingName, principalId: 'owner' }
  const owner: Actor = { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' }
  if (contact && !contact.owner) {
    const id = contact.id ?? contact.name
    const actor: Actor = { kind: contact.kind, id, name: contact.name, principalId: id }
    return {
      kind: 'a2a',
      title: contact.name,
      participants: [being, actor],
      members: [
        { actorId: being.id, role: 'participant' },
        { actorId: actor.id, role: 'participant' },
        { actorId: owner.id, role: 'observer' },
      ],
    }
  }
  return {
    kind: 'human',
    title: 'Owner',
    participants: [owner, being],
    members: [
      { actorId: owner.id, role: 'participant' },
      { actorId: being.id, role: 'participant' },
    ],
  }
}

function toMessage(row: Record<string, unknown>): SessionMessage {
  return {
    id: String(row.id),
    senderId: String(row.sender_id),
    senderName: String(row.sender_name),
    senderKind: row.sender_kind as ActorKind,
    role: row.role as SessionMessage['role'],
    text: String(row.text),
    ...(row.parts === null ? {} : { parts: JSON.parse(String(row.parts)) as unknown[] }),
    ...(row.to_actor === null || row.to_actor === undefined ? {} : { to: String(row.to_actor) }),
    at: Number(row.at),
  }
}

function toSummary(row: Record<string, unknown>): SessionSummary {
  const goal = row.goal === null ? undefined : String(row.goal)
  const nextCheckAt = row.next_check_at === null ? undefined : Number(row.next_check_at)
  const interest = row.interest === null ? undefined : Number(row.interest)
  const relevance = row.relevance === null ? undefined : Number(row.relevance)
  const schedule: SessionSchedule = {
    ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
    ...(interest === undefined ? {} : { interest }),
    ...(relevance === undefined ? {} : { relevance }),
  }
  return {
    id: String(row.id),
    kind: row.kind as SessionKind,
    title: String(row.title),
    ...(goal === undefined ? {} : { goal }),
    participants: JSON.parse(String(row.participants)) as Actor[],
    members: JSON.parse(String(row.members)) as SessionMember[],
    lastMessage: String(row.last_message),
    ...(row.last_to === null || row.last_to === undefined ? {} : { to: String(row.last_to) }),
    unread: Number(row.unread),
    status: row.status as SessionStatus,
    updatedAt: Number(row.updated_at),
    ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
    ...(interest === undefined ? {} : { interest }),
    ...(relevance === undefined ? {} : { relevance }),
    ...(Object.keys(schedule).length === 0 ? {} : { schedule }),
  }
}

export function openSessions(db: DatabaseSync, space: string, now: () => number) {
  db.exec(schema)
  const info = db.prepare('PRAGMA table_info(session_messages_v1)').all() as { name: string }[]
  if (!info.some((column) => column.name === 'to_actor'))
    db.exec('ALTER TABLE session_messages_v1 ADD COLUMN to_actor TEXT')
  function ensure(session: string, init: SessionInit) {
    const id = text(session)
    const title = text(init.title)
    db.prepare(
      `INSERT INTO sessions_v1(space,id,kind,title,goal,participants,members,last_message,unread,status,
         next_check_at,interest,relevance,updated_at)
       VALUES(?,?,?,?,?,?,?,'',0,'idle',?,?,?,?)
       ON CONFLICT(space,id) DO UPDATE SET
         goal=COALESCE(excluded.goal,sessions_v1.goal),
         next_check_at=COALESCE(excluded.next_check_at,sessions_v1.next_check_at),
         interest=COALESCE(excluded.interest,sessions_v1.interest),
         relevance=COALESCE(excluded.relevance,sessions_v1.relevance),
         updated_at=excluded.updated_at`,
    ).run(
      space,
      id,
      init.kind,
      title,
      init.goal ?? null,
      JSON.stringify(init.participants),
      JSON.stringify(init.members),
      init.nextCheckAt ?? null,
      init.interest ?? null,
      init.relevance ?? null,
      now(),
    )
  }
  function record(session: string, input: RecordInput): SessionMessage {
    const id = text(session)
    const at = now()
    const messageId = randomUUID()
    const parts = input.parts === undefined ? null : JSON.stringify(input.parts)
    const unread = input.senderId === 'owner' ? 0 : 1
    atomic(db, () => {
      const changed = db
        .prepare(
          'UPDATE sessions_v1 SET last_message=?, unread=unread+?, updated_at=? WHERE space=? AND id=?',
        )
        .run(input.text, unread, at, space, id).changes
      if (changed !== 1) throw Error('NOT_FOUND')
      const seq = Number(
        db
          .prepare(
            'SELECT COALESCE(MAX(seq),0)+1 AS n FROM session_messages_v1 WHERE space=? AND session=?',
          )
          .get(space, id)!.n,
      )
      db.prepare(
        `INSERT INTO session_messages_v1(space,session,seq,id,sender_id,sender_name,sender_kind,
           role,text,parts,to_actor,at,pending) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        space,
        id,
        seq,
        messageId,
        input.senderId,
        input.senderName,
        input.senderKind,
        input.role,
        input.text,
        parts,
        input.to ?? null,
        at,
        input.pending ? 1 : 0,
      )
    })
    return {
      id: messageId,
      senderId: input.senderId,
      senderName: input.senderName,
      senderKind: input.senderKind,
      role: input.role,
      text: input.text,
      ...(input.parts === undefined ? {} : { parts: input.parts }),
      ...(input.to === undefined ? {} : { to: input.to }),
      at,
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS session_seen_v1(
    space TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(space,session,id)) STRICT;`)
  function recordOnce(session: string, externalId: string, input: RecordInput): SessionMessage | undefined {
    const id = text(session)
    const inserted = db
      .prepare('INSERT OR IGNORE INTO session_seen_v1(space,session,id) VALUES(?,?,?)')
      .run(space, id, text(externalId)).changes
    if (!inserted) return undefined
    return record(id, input)
  }
  function interject(session: string, value: string, to?: string) {
    text(value, 4096)
    return record(session, {
      senderId: 'owner',
      senderName: 'Owner',
      senderKind: 'human',
      role: 'user',
      text: value,
      ...(to === undefined ? {} : { to: text(to) }),
      pending: true,
    })
  }
  function pending(session: string) {
    text(session)
    const rows = db
      .prepare(
        `SELECT id,sender_id,sender_name,sender_kind,role,text,parts,to_actor,at FROM session_messages_v1
         WHERE space=? AND session=? AND pending=1 ORDER BY seq`,
      )
      .all(space, session)
    if (!rows.length) return []
    db.prepare(
      'UPDATE session_messages_v1 SET pending=0 WHERE space=? AND session=? AND pending=1',
    ).run(space, session)
    return rows.map(toMessage)
  }
  const columns = `id,kind,title,goal,participants,members,last_message,unread,status,
    updated_at,next_check_at,interest,relevance,
    (SELECT to_actor FROM session_messages_v1 m WHERE m.space=sessions_v1.space AND m.session=sessions_v1.id
      ORDER BY m.seq DESC LIMIT 1) AS last_to`
  function list(): SessionSummary[] {
    return (
      db
        .prepare(`SELECT ${columns} FROM sessions_v1 WHERE space=? ORDER BY updated_at DESC,id DESC`)
        .all(space) as Record<string, unknown>[]
    ).map(toSummary)
  }
  function get(session: string): SessionSummary | undefined {
    const row = db
      .prepare(`SELECT ${columns} FROM sessions_v1 WHERE space=? AND id=?`)
      .get(space, text(session)) as Record<string, unknown> | undefined
    return row && toSummary(row)
  }
  function pageList(at: number, id: string, limit: number): SessionSummary[] {
    return (
      db
        .prepare(
          `SELECT ${columns} FROM sessions_v1
           WHERE space=? AND (updated_at < ? OR (updated_at = ? AND id < ?))
           ORDER BY updated_at DESC,id DESC LIMIT ?`,
        )
        .all(space, at, at, id, limit) as Record<string, unknown>[]
    ).map(toSummary)
  }
  function page(session: string, before: number | undefined, limit: number, excerpt: number) {
    const rows = db
      .prepare(
        `SELECT seq,id,sender_id,sender_name,sender_kind,role,substr(text,1,?) AS text,
           length(text)>? AS truncated,parts,to_actor,at FROM session_messages_v1
         WHERE space=? AND session=? AND seq<? ORDER BY seq DESC LIMIT ?`,
      )
      .all(excerpt, excerpt, space, text(session), before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    const page = rows.slice(0, limit).reverse()
    return {
      messages: page.map((row) => ({
        ...toMessage(row),
        ...(Number(row.truncated) === 1 ? { truncated: true as const } : {}),
      })),
      nextBefore: rows.length > limit ? String(page[0]!.seq) : null,
    }
  }
  function read(session: string) {
    const id = text(session)
    if (!db.prepare('SELECT 1 FROM sessions_v1 WHERE space=? AND id=?').get(space, id))
      throw Error('NOT_FOUND')
    db.prepare('UPDATE sessions_v1 SET unread=0 WHERE space=? AND id=?').run(space, id)
    return db
      .prepare(
        `SELECT id,sender_id,sender_name,sender_kind,role,text,parts,to_actor,at FROM session_messages_v1
         WHERE space=? AND session=? ORDER BY seq`,
      )
      .all(space, id)
      .map(toMessage)
  }
  function updateMeta(session: string, init: SessionInit): SessionSummary {
    const id = text(session)
    const changed = db
      .prepare(
        `UPDATE sessions_v1 SET kind=?,title=?,participants=?,members=?,next_check_at=?,
           interest=?,relevance=?,updated_at=? WHERE space=? AND id=?`,
      )
      .run(
        init.kind,
        text(init.title),
        JSON.stringify(init.participants),
        JSON.stringify(init.members),
        init.nextCheckAt ?? null,
        init.interest ?? null,
        init.relevance ?? null,
        now(),
        space,
        id,
      ).changes
    if (changed !== 1) throw Error('NOT_FOUND')
    return get(id)!
  }
  function setStatus(session: string, status: SessionStatus) {
    db.prepare('UPDATE sessions_v1 SET status=?, updated_at=? WHERE space=? AND id=?').run(
      status,
      now(),
      space,
      text(session),
    )
  }
  function rename(session: string, title: string): SessionSummary {
    const id = text(session)
    const value = text(title, 80)
    const changed = db
      .prepare('UPDATE sessions_v1 SET title=?, updated_at=? WHERE space=? AND id=?')
      .run(value, now(), space, id).changes
    if (changed !== 1) throw Error('NOT_FOUND')
    return get(id)!
  }
  function stop(session: string) {
    return (
      db
        .prepare("UPDATE sessions_v1 SET status='stopped', updated_at=? WHERE space=? AND id=?")
        .run(now(), space, text(session)).changes === 1
    )
  }
  function a2a(principal: string, contextId: string, access?: string) {
    const key = access ?? ''
    const row = db
      .prepare(
        'SELECT session FROM a2a_sessions_v1 WHERE space=? AND principal=? AND context_id=? AND access=?',
      )
      .get(space, text(principal), text(contextId), key)
    if (row) return String(row.session)
    const session = digest('a2a', principal, contextId, ...(access ? [access] : []))
    db.prepare('INSERT INTO a2a_sessions_v1 VALUES(?,?,?,?,?)').run(
      space,
      principal,
      contextId,
      key,
      session,
    )
    return session
  }
  return {
    ensure,
    record,
    recordOnce,
    interject,
    pending,
    list,
    get,
    pageList,
    page,
    read,
    setStatus,
    updateMeta,
    rename,
    stop,
    a2a,
  }
}
