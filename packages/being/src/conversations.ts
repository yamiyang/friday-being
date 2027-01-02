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
  parent_session_id?: string
  thread_id?: string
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
  /** A2A thread inside this same session. */
  thread_id?: string
  from?: string
  kind?: string
  visibility?: 'owner' | 'thread' | 'group'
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
  parentSessionId?: string
  threadId?: string
}
export interface ReadOptions {
  view?: 'owner' | 'thread' | 'all'
  threadId?: string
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
  thread_id?: string
  from?: string
  kind?: string
  visibility?: 'owner' | 'thread' | 'group'
}
export type ThreadStatus = 'open' | 'waiting' | 'closed'
export interface Thread {
  thread_id: string
  session: string
  peer_id: string
  peer_name: string
  title: string
  purpose: string
  origin_session_id: string
  origin_participants: Actor[]
  origin_last_message: string
  origin_actor: Actor
  origin_being: string
  report_to: string
  parent_session_id: string
  depth: number
  chain: string[]
  status: ThreadStatus
  created_at: number
  updated_at: number
  task_id?: string
  context_id?: string
  last_message?: string
}
export interface ThreadInput {
  thread_id?: string
  origin_session_id?: string
  peer_id: string
  peer_name: string
  title: string
  purpose: string
  origin_participants: Actor[]
  origin_last_message: string
  origin_actor: Actor
  origin_being: string
  report_to: string
  parent_session_id?: string
  depth?: number
  chain?: string[]
  context_id?: string
}
export type ThreadPatch = Partial<
  Pick<Thread, 'title' | 'purpose' | 'status' | 'task_id' | 'context_id'>
>
export interface Projection {
  local_session_id: string
  canonical_session_id: string
  thread_id: string
  participant: string
  origin_being: string
  created_at: number
  updated_at: number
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
 interest REAL, relevance REAL, parent_session_id TEXT, thread_id TEXT,
 updated_at INTEGER NOT NULL, PRIMARY KEY(space,id)
) STRICT;
CREATE TABLE IF NOT EXISTS session_messages_v1(
 space TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
 sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, sender_kind TEXT NOT NULL, role TEXT NOT NULL,
 text TEXT NOT NULL, parts TEXT, to_actor TEXT, thread_id TEXT, from_actor TEXT, kind TEXT,
 visibility TEXT NOT NULL DEFAULT 'owner', at INTEGER NOT NULL, pending INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(space,session,seq), UNIQUE(space,session,id)
) STRICT;
CREATE TABLE IF NOT EXISTS threads_v1(
 space TEXT NOT NULL, thread_id TEXT NOT NULL, session TEXT NOT NULL, peer_id TEXT NOT NULL,
 peer_name TEXT NOT NULL, title TEXT NOT NULL, purpose TEXT NOT NULL,
 origin_session_id TEXT NOT NULL, origin_participants TEXT NOT NULL,
 origin_last_message TEXT NOT NULL, origin_actor TEXT NOT NULL, origin_being TEXT NOT NULL DEFAULT '',
 report_to TEXT NOT NULL DEFAULT '', parent_session_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, task_id TEXT, context_id TEXT,
 last_message TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(space,thread_id)
) STRICT;
CREATE TABLE IF NOT EXISTS session_projections(
 space TEXT NOT NULL, local_session_id TEXT NOT NULL, canonical_session_id TEXT NOT NULL,
 thread_id TEXT NOT NULL, participant TEXT NOT NULL, origin_being TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 PRIMARY KEY(space,local_session_id)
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
    ...(row.thread_id === null || row.thread_id === undefined ? {} : { thread_id: String(row.thread_id) }),
    ...(row.from_actor === null || row.from_actor === undefined ? {} : { from: String(row.from_actor) }),
    ...(row.kind === null || row.kind === undefined ? {} : { kind: String(row.kind) }),
    visibility: row.visibility as 'owner' | 'thread' | 'group',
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
    ...(row.parent_session_id === null || row.parent_session_id === undefined
      ? {}
      : { parent_session_id: String(row.parent_session_id) }),
    ...(row.thread_id === null || row.thread_id === undefined
      ? {}
      : { thread_id: String(row.thread_id) }),
  }
}

export function openSessions(db: DatabaseSync, space: string, now: () => number) {
  db.exec(schema)
  const info = db.prepare('PRAGMA table_info(session_messages_v1)').all() as { name: string }[]
  if (!info.some((column) => column.name === 'to_actor'))
    db.exec('ALTER TABLE session_messages_v1 ADD COLUMN to_actor TEXT')
  for (const column of ['thread_id', 'from_actor', 'kind'])
    if (!info.some((item) => item.name === column))
      db.exec(`ALTER TABLE session_messages_v1 ADD COLUMN ${column} TEXT`)
  const sessionInfo = db.prepare('PRAGMA table_info(sessions_v1)').all() as { name: string }[]
  if (!sessionInfo.some((column) => column.name === 'parent_session_id'))
    db.exec('ALTER TABLE sessions_v1 ADD COLUMN parent_session_id TEXT')
  if (!sessionInfo.some((column) => column.name === 'thread_id'))
    db.exec('ALTER TABLE sessions_v1 ADD COLUMN thread_id TEXT')
  const messageInfo = db.prepare('PRAGMA table_info(session_messages_v1)').all() as { name: string }[]
  if (!messageInfo.some((column) => column.name === 'visibility'))
    db.exec("ALTER TABLE session_messages_v1 ADD COLUMN visibility TEXT NOT NULL DEFAULT 'owner'")
  const threadInfo = db.prepare('PRAGMA table_info(threads_v1)').all() as { name: string }[]
  for (const column of ['last_message', 'origin_being', 'report_to', 'parent_session_id']) {
    if (!threadInfo.some((item) => item.name === column))
      db.exec(`ALTER TABLE threads_v1 ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
  }
  if (!threadInfo.some((item) => item.name === 'depth'))
    db.exec('ALTER TABLE threads_v1 ADD COLUMN depth INTEGER NOT NULL DEFAULT 1')
  if (!threadInfo.some((item) => item.name === 'chain'))
    db.exec("ALTER TABLE threads_v1 ADD COLUMN chain TEXT NOT NULL DEFAULT '[]'")
  function ensure(session: string, init: SessionInit) {
    const id = text(session)
    const title = text(init.title)
    db.prepare(
      `INSERT INTO sessions_v1(space,id,kind,title,goal,participants,members,last_message,unread,status,
         next_check_at,interest,relevance,parent_session_id,thread_id,updated_at)
       VALUES(?,?,?,?,?,?,?,'',0,'idle',?,?,?,?,?,?)
       ON CONFLICT(space,id) DO UPDATE SET
         goal=COALESCE(excluded.goal,sessions_v1.goal),
         next_check_at=COALESCE(excluded.next_check_at,sessions_v1.next_check_at),
         interest=COALESCE(excluded.interest,sessions_v1.interest),
         relevance=COALESCE(excluded.relevance,sessions_v1.relevance),
         parent_session_id=COALESCE(excluded.parent_session_id,sessions_v1.parent_session_id),
         thread_id=COALESCE(excluded.thread_id,sessions_v1.thread_id),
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
      init.parentSessionId ?? null,
      init.threadId ?? null,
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
           role,text,parts,to_actor,thread_id,from_actor,kind,visibility,at,pending) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
        input.thread_id ?? null,
        input.from ?? null,
        input.kind ?? null,
        input.visibility ?? (input.thread_id ? 'thread' : 'owner'),
        at,
        input.pending ? 1 : 0,
      )
      if (input.thread_id)
        db.prepare(
          'UPDATE threads_v1 SET last_message=?,updated_at=? WHERE space=? AND thread_id=?',
        ).run(input.text, at, space, input.thread_id)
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
      ...(input.thread_id === undefined ? {} : { thread_id: input.thread_id }),
      ...(input.from === undefined ? {} : { from: input.from }),
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      visibility: input.visibility ?? (input.thread_id ? 'thread' : 'owner'),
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
        `SELECT id,sender_id,sender_name,sender_kind,role,text,parts,to_actor,thread_id,from_actor,kind,visibility,at FROM session_messages_v1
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
    updated_at,next_check_at,interest,relevance,parent_session_id,thread_id,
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
           length(text)>? AS truncated,parts,to_actor,thread_id,from_actor,kind,visibility,at FROM session_messages_v1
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
  function read(session: string, options: ReadOptions = {}) {
    const id = text(session)
    if (!db.prepare('SELECT 1 FROM sessions_v1 WHERE space=? AND id=?').get(space, id))
      throw Error('NOT_FOUND')
    db.prepare('UPDATE sessions_v1 SET unread=0 WHERE space=? AND id=?').run(space, id)
    const canonical = db
      .prepare('SELECT 1 FROM threads_v1 WHERE space=? AND session=? AND origin_session_id=? LIMIT 1')
      .get(space, id, id)
    const view = options.view ?? (projection(id) || !canonical ? 'all' : 'owner')
    let where = 'space=? AND session=?'
    const params: (string | number)[] = [space, id]
    if (view === 'owner') where += " AND visibility='owner'"
    else if (view === 'thread') {
      where += " AND visibility='thread'"
      if (options.threadId) {
        where += ' AND thread_id=?'
        params.push(text(options.threadId))
      }
    }
    return db
      .prepare(
        `SELECT id,sender_id,sender_name,sender_kind,role,text,parts,to_actor,thread_id,from_actor,kind,visibility,at FROM session_messages_v1
         WHERE ${where} ORDER BY seq`,
      )
      .all(...params)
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
    const id = text(session)
    const stopped =
      db
        .prepare("UPDATE sessions_v1 SET status='stopped', updated_at=? WHERE space=? AND id=?")
        .run(now(), space, id).changes === 1
    if (stopped)
      db.prepare(
        "UPDATE threads_v1 SET status='closed', updated_at=? WHERE space=? AND session=? AND status<>'closed'",
      ).run(now(), space, id)
    return stopped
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
  function projection(localSession: string): Projection | undefined {
    const row = db
      .prepare('SELECT * FROM session_projections WHERE space=? AND local_session_id=?')
      .get(space, text(localSession)) as Record<string, unknown> | undefined
    return (
      row && {
        local_session_id: String(row.local_session_id),
        canonical_session_id: String(row.canonical_session_id),
        thread_id: String(row.thread_id),
        participant: String(row.participant),
        origin_being: String(row.origin_being),
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
      }
    )
  }
  function upsertProjection(
    localSession: string,
    input: {
      canonical_session_id: string
      thread_id: string
      participant: string
      origin_being: string
    },
  ): Projection {
    const id = text(localSession)
    const at = now()
    db.prepare(
      `INSERT INTO session_projections(space,local_session_id,canonical_session_id,thread_id,
         participant,origin_being,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(space,local_session_id) DO UPDATE SET
         canonical_session_id=excluded.canonical_session_id,thread_id=excluded.thread_id,
         participant=excluded.participant,origin_being=excluded.origin_being,updated_at=excluded.updated_at`,
    ).run(
      space,
      id,
      text(input.canonical_session_id, 128),
      text(input.thread_id, 128),
      text(input.participant, 128),
      text(input.origin_being, 128),
      at,
      at,
    )
    return projection(id)!
  }
  function toThread(row: Record<string, unknown>): Thread {
    return {
      thread_id: String(row.thread_id),
      session: String(row.session),
      peer_id: String(row.peer_id),
      peer_name: String(row.peer_name),
      title: String(row.title),
      purpose: String(row.purpose),
      origin_session_id: String(row.origin_session_id),
      origin_participants: JSON.parse(String(row.origin_participants)) as Actor[],
      origin_last_message: String(row.origin_last_message),
      origin_actor: JSON.parse(String(row.origin_actor)) as Actor,
      origin_being: String(row.origin_being),
      report_to: String(row.report_to),
      parent_session_id: String(row.parent_session_id),
      depth: Number(row.depth),
      chain: JSON.parse(String(row.chain)) as string[],
      status: row.status as ThreadStatus,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      ...(row.task_id === null || row.task_id === undefined ? {} : { task_id: String(row.task_id) }),
      ...(row.context_id === null || row.context_id === undefined ? {} : { context_id: String(row.context_id) }),
      ...(row.last_message === null || row.last_message === undefined || row.last_message === '' ? {} : { last_message: String(row.last_message) }),
    }
  }
  function thread(threadId: string): Thread | undefined {
    const row = db
      .prepare('SELECT * FROM threads_v1 WHERE space=? AND thread_id=?')
      .get(space, text(threadId)) as Record<string, unknown> | undefined
    return row && toThread(row)
  }
  function createdThreads(creator: string, peerId: string): Thread[] {
    return (
      db
        .prepare(
          'SELECT * FROM threads_v1 WHERE space=? AND origin_being=? AND peer_id=? ORDER BY updated_at DESC, created_at DESC',
        )
        .all(space, text(creator), text(peerId)) as Record<string, unknown>[]
    ).map(toThread)
  }
  function threads(session: string): Thread[] {
    return (
      db
        .prepare('SELECT * FROM threads_v1 WHERE space=? AND session=? ORDER BY created_at,thread_id')
        .all(space, text(session)) as Record<string, unknown>[]
    ).map(toThread)
  }
  function findThread(session: string, peerId: string, threadId?: string): Thread | undefined {
    const id = text(session)
    if (threadId !== undefined) {
      const found = thread(threadId)
      return found && found.session === id && found.peer_id === peerId ? found : undefined
    }
    const row = db
      .prepare(
        "SELECT * FROM threads_v1 WHERE space=? AND session=? AND peer_id=? AND status<>'closed' ORDER BY updated_at DESC,rowid DESC LIMIT 1",
      )
      .get(space, id, text(peerId)) as Record<string, unknown> | undefined
    return row && toThread(row)
  }
  function createThread(session: string, input: ThreadInput): Thread {
    const id = text(session)
    const threadId = input.thread_id ?? 'thread:' + randomUUID()
    const at = now()
    db.prepare(
      `INSERT INTO threads_v1(space,thread_id,session,peer_id,peer_name,title,purpose,
         origin_session_id,origin_participants,origin_last_message,origin_actor,origin_being,
         report_to,parent_session_id,depth,chain,status,created_at,updated_at,task_id,context_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?,?,NULL,?)`,
    ).run(
      space,
      text(threadId),
      id,
      text(input.peer_id),
      text(input.peer_name, 128),
      text(input.title, 80),
      text(input.purpose, 200),
      input.origin_session_id ?? id,
      JSON.stringify(input.origin_participants),
      input.origin_last_message,
      JSON.stringify(input.origin_actor),
      input.origin_being,
      input.report_to,
      input.parent_session_id ?? id,
      input.depth ?? 1,
      JSON.stringify(input.chain ?? []),
      at,
      at,
      input.context_id ?? null,
    )
    return thread(threadId)!
  }
  function updateThread(session: string, threadId: string, patch: ThreadPatch): Thread {
    const current = thread(threadId)
    if (!current || current.session !== text(session)) throw Error('NOT_FOUND')
    const next = { ...current, ...patch }
    db.prepare(
      `UPDATE threads_v1 SET title=?,purpose=?,status=?,task_id=?,context_id=?,updated_at=?
       WHERE space=? AND thread_id=?`,
    ).run(
      text(next.title, 80),
      text(next.purpose, 200),
      next.status,
      next.task_id ?? null,
      next.context_id ?? null,
      now(),
      space,
      current.thread_id,
    )
    return thread(threadId)!
  }
  function closeThread(session: string, threadId: string): Thread {
    return updateThread(session, threadId, { status: 'closed' })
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
    thread,
    threads,
    createdThreads,
    findThread,
    createThread,
    updateThread,
    closeThread,
    projection,
    upsertProjection,
  }
}
