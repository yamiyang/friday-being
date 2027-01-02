import { expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { openSessions, conversationMeta } from '../../packages/being/src/conversations.js'

function setup() {
  const db = new DatabaseSync(':memory:')
  const store = openSessions(db, '["local","self","A1"]', () => 100)
  const meta = conversationMeta('A1')
  store.ensure('s1', { ...meta, title: 'Owner' })
  return { db, store }
}

test('threads record origin, keep owner and thread visibility separate, and project thread messages', () => {
  const { db, store } = setup()
  store.record('s1', {
    senderId: 'owner', senderName: 'Owner', senderKind: 'human', role: 'user', text: 'owner hello', to: 'A1',
  })
  const thread = store.createThread('s1', {
    peer_id: 'a2', peer_name: 'A2', title: 'Trip', purpose: 'Plan the trip and report the result',
    origin_participants: [
      { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
      { kind: 'agent', id: 'A1', name: 'A1', principalId: 'owner' },
    ],
    origin_last_message: 'owner hello',
    origin_actor: { kind: 'agent', id: 'A1', name: 'A1', principalId: 'owner' },
    origin_being: 'A1', report_to: 's1', depth: 1, chain: ['A1'],
  })
  expect(thread).toMatchObject({
    session: 's1', peer_id: 'a2', title: 'Trip', purpose: 'Plan the trip and report the result',
    origin_session_id: 's1', origin_last_message: 'owner hello', parent_session_id: 's1',
    depth: 1, chain: ['A1'], status: 'open',
  })
  const sent = store.record('s1', {
    senderId: 'A1', senderName: 'A1', senderKind: 'agent', role: 'assistant', text: 'hello A2',
    to: 'a2', thread_id: thread.thread_id, from: 'A1', kind: 'a2a', visibility: 'thread',
  })
  const peer = store.record('s1', {
    senderId: 'a2', senderName: 'A2', senderKind: 'agent', role: 'user', text: 'A2 reply',
    to: 'A1', thread_id: thread.thread_id, from: 'a2', kind: 'a2a',
  })
  expect(sent).toMatchObject({ thread_id: thread.thread_id, from: 'A1', kind: 'a2a', visibility: 'thread' })
  expect(peer.visibility).toBe('thread')
  // owner UI view excludes thread messages; thread view excludes owner messages
  expect(store.read('s1').map((m) => m.text)).toEqual(['owner hello'])
  expect(store.read('s1', { view: 'thread', threadId: thread.thread_id }).map((m) => m.text)).toEqual([
    'hello A2', 'A2 reply',
  ])
  expect(store.read('s1', { view: 'thread' }).every((m) => m.visibility === 'thread')).toBe(true)
  expect(store.read('s1', { view: 'all' }).map((m) => m.text)).toEqual(['owner hello', 'hello A2', 'A2 reply'])
  expect(store.threads('s1')).toHaveLength(1)
  expect(store.thread(thread.thread_id)?.last_message).toBe('A2 reply')
  expect(store.findThread('s1', 'a2')).toMatchObject({ thread_id: thread.thread_id })
  expect(store.findThread('s1', 'a2', thread.thread_id)).toMatchObject({ thread_id: thread.thread_id })
  expect(store.findThread('s1', 'a2', 'missing')).toBeUndefined()
  expect(store.findThread('s1', 'other')).toBeUndefined()

  // a2's local projection session only contains its own thread messages
  const p2 = 'p2'
  const projectionMeta = conversationMeta('A2', { id: 'a1', name: 'A1', kind: 'agent' })
  store.ensure(p2, {
    ...projectionMeta, title: 'Trip', goal: 'Plan the trip and report the result',
    parentSessionId: 's1', threadId: thread.thread_id,
  })
  store.upsertProjection(p2, {
    canonical_session_id: 's1', thread_id: thread.thread_id, participant: 'A2', origin_being: 'A1',
  })
  expect(store.projection(p2)).toMatchObject({
    canonical_session_id: 's1', thread_id: thread.thread_id, participant: 'A2', origin_being: 'A1',
  })
  store.record(p2, {
    senderId: 'a1', senderName: 'A1', senderKind: 'agent', role: 'user', text: 'hello A2',
    to: 'A2', thread_id: thread.thread_id, from: 'a1', kind: 'a2a', visibility: 'thread',
  })
  expect(store.get(p2)).toMatchObject({ kind: 'a2a', parent_session_id: 's1', thread_id: thread.thread_id })
  expect(store.read(p2).map((m) => m.text)).toEqual(['hello A2'])
  expect(store.read(p2).every((m) => m.visibility === 'thread')).toBe(true)
  expect(store.read(p2).some((m) => m.text === 'owner hello')).toBe(false)

  // updating, closing and stopping sessions close threads
  expect(store.updateThread('s1', thread.thread_id, { purpose: 'Updated purpose' }).purpose).toBe('Updated purpose')
  expect(store.updateThread('s1', thread.thread_id, { task_id: 't1', status: 'waiting' })).toMatchObject({
    task_id: 't1', status: 'waiting',
  })
  expect(() => store.updateThread('s1', 'missing', { title: 'x' })).toThrow('NOT_FOUND')
  expect(store.closeThread('s1', thread.thread_id).status).toBe('closed')
  expect(store.findThread('s1', 'a2')).toBeUndefined()
  const second = store.createThread('s1', {
    peer_id: 'a2', peer_name: 'A2', title: 'Second', purpose: 'Second outcome',
    origin_participants: [], origin_last_message: '', origin_actor: { kind: 'agent', id: 'A1', name: 'A1', principalId: 'owner' },
    origin_being: 'A1', report_to: 's1',
  })
  expect(store.stop('s1')).toBe(true)
  expect(store.thread(second.thread_id)?.status).toBe('closed')
  db.close()
})

test('legacy thread tables gain new columns and defaults on open', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE threads_v1(space TEXT NOT NULL, thread_id TEXT NOT NULL, session TEXT NOT NULL,
    peer_id TEXT NOT NULL, peer_name TEXT NOT NULL, title TEXT NOT NULL, purpose TEXT NOT NULL,
    origin_session_id TEXT NOT NULL, origin_participants TEXT NOT NULL, origin_last_message TEXT NOT NULL,
    origin_actor TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    task_id TEXT, context_id TEXT, PRIMARY KEY(space, thread_id)) STRICT;`)
  const store = openSessions(db, '["local","self","A1"]', () => 100)
  const info = db.prepare('PRAGMA table_info(threads_v1)').all() as { name: string }[]
  for (const name of ['last_message', 'origin_being', 'report_to', 'parent_session_id', 'depth', 'chain'])
    expect(info.map((column) => column.name)).toContain(name)
  db.prepare(`INSERT INTO threads_v1(space,thread_id,session,peer_id,peer_name,title,purpose,origin_session_id,
    origin_participants,origin_last_message,origin_actor,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    '["local","self","A1"]', 'thread:old', 's1', 'a2', 'A2', 'Old', 'Old purpose', 's1', '[]', '', '{}', 'open', 1, 1,
  )
  const old = store.thread('thread:old')
  expect(old).toMatchObject({ depth: 1, chain: [], origin_being: '', report_to: '', parent_session_id: '' })
  db.close()
})
