import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { closeWindows, initialize } from '../../packages/being/src/store.js'
import { conversationMeta, openSessions } from '../../packages/being/src/conversations.js'

const scope = { tenant: 'local', owner: 'me', id: 'friday' }
const space = JSON.stringify(['local', 'me', 'friday'])
function setup() {
  const db = new DatabaseSync(':memory:')
  initialize(db, scope)
  let time = 100
  const store = openSessions(db, space, () => ++time)
  return { db, store }
}

test('sessions store summaries and normalized messages, with unread reset on read', () => {
  const { db, store } = setup()
  const human = conversationMeta('Friday')
  expect(human).toEqual({
    kind: 'human',
    title: 'Owner',
    participants: [
      { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
      { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
    ],
    members: [
      { actorId: 'owner', role: 'participant' },
      { actorId: 'Friday', role: 'participant' },
    ],
  })
  store.ensure('s1', human)
  expect(store.list()).toEqual([
    {
      id: 's1',
      kind: 'human',
      title: 'Owner',
      participants: human.participants,
      members: human.members,
      lastMessage: '',
      unread: 0,
      status: 'idle',
      updatedAt: expect.any(Number),
    },
  ])
  const owner = store.record('s1', {
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
    role: 'user',
    text: 'hello',
  })
  const assistant = store.record('s1', {
    senderId: 'Friday',
    senderName: 'Friday',
    senderKind: 'agent',
    role: 'assistant',
    text: 'hi',
    parts: [{ text: 'hi' }],
  })
  expect(owner).toEqual({
    id: expect.any(String),
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
    role: 'user',
    text: 'hello',
    at: expect.any(Number),
  })
  expect(assistant.parts).toEqual([{ text: 'hi' }])
  expect(store.list()[0]).toMatchObject({ lastMessage: 'hi', unread: 1, status: 'idle' })
  expect(store.read('s1')).toEqual([owner, assistant])
  expect(store.list()[0]!.unread).toBe(0)
  expect(() => store.read('missing')).toThrow('NOT_FOUND')
  expect(() =>
    store.record('missing', {
      senderId: 'owner',
      senderName: 'Owner',
      senderKind: 'human',
      role: 'user',
      text: 'x',
    }),
  ).toThrow('NOT_FOUND')
  db.close()
})

test('session metadata covers A2A actors, observers, schedule fields and updates', () => {
  const { db, store } = setup()
  const peer = conversationMeta('Friday', { id: 'peer-1', name: 'Peer', kind: 'agent' })
  expect(peer).toEqual({
    kind: 'a2a',
    title: 'Peer',
    participants: [
      { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
      { kind: 'agent', id: 'peer-1', name: 'Peer', principalId: 'peer-1' },
      { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
    ],
    members: [
      { actorId: 'Friday', role: 'participant' },
      { actorId: 'peer-1', role: 'participant' },
      { actorId: 'owner', role: 'observer' },
    ],
  })
  expect(conversationMeta('Friday', { name: 'Human', kind: 'human' }).participants[1]).toEqual({
    kind: 'human',
    id: 'Human',
    name: 'Human',
    principalId: 'Human',
  })
  expect(conversationMeta('Friday', { id: 'boss', name: 'Boss', kind: 'human', owner: true })).toMatchObject({
    kind: 'human',
    title: 'Owner',
  })
  store.ensure('a1', { ...peer, goal: 'plan', nextCheckAt: 500, interest: 0.5, relevance: 0.75 })
  store.ensure('a1', peer)
  const summary = store.list().find((item) => item.id === 'a1')!
  expect(summary).toMatchObject({
    kind: 'a2a',
    goal: 'plan',
    nextCheckAt: 500,
    interest: 0.5,
    relevance: 0.75,
    schedule: { nextCheckAt: 500, interest: 0.5, relevance: 0.75 },
  })
  store.ensure('a1', { ...peer, title: 'Ignored', goal: 'next' })
  expect(store.list().find((item) => item.id === 'a1')).toMatchObject({
    title: 'Peer',
    goal: 'next',
    nextCheckAt: 500,
  })
  expect(store.rename('a1', 'Renamed')).toMatchObject({
    id: 'a1',
    title: 'Renamed',
    goal: 'next',
    nextCheckAt: 500,
  })
  store.ensure('a1', peer)
  expect(store.rename('a1', 'x'.repeat(80)).title).toHaveLength(80)
  expect(store.rename('a1', 'Renamed').title).toBe('Renamed')
  expect(store.list().find((item) => item.id === 'a1')!.title).toBe('Renamed')
  expect(() => store.rename('missing', 'x')).toThrow('NOT_FOUND')
  for (const title of ['', ' ', 'x'.repeat(81)])
    expect(() => store.rename('a1', title)).toThrow('INVALID_INPUT')
  db.close()
})

test('interjections are owner messages that wait for the next model step and stop marks sessions', () => {
  const { db, store } = setup()
  store.ensure('a1', conversationMeta('Friday', { id: 'peer-1', name: 'Peer', kind: 'agent' }))
  const injected = store.interject('a1', 'owner note')
  expect(injected).toMatchObject({
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
    role: 'user',
    text: 'owner note',
  })
  expect(store.read('a1')).toEqual([injected])
  expect(store.pending('a1')).toEqual([injected])
  expect(store.pending('a1')).toEqual([])
  expect(() => store.interject('a1', ' ')).toThrow('INVALID_INPUT')
  expect(() => store.interject('missing', 'hi')).toThrow('NOT_FOUND')
  store.setStatus('a1', 'running')
  expect(store.list()[0]!.status).toBe('running')
  expect(store.stop('a1')).toBe(true)
  expect(store.list()[0]!.status).toBe('stopped')
  expect(store.stop('missing')).toBe(false)
  db.close()
})

test('A2A context mapping keeps sessions per context and access, and closing windows erases them', () => {
  const { db, store } = setup()
  const first = store.a2a('peer', 'ctx')
  expect(store.a2a('peer', 'ctx')).toBe(first)
  expect(store.a2a('peer', 'ctx2')).not.toBe(first)
  const chat = store.a2a('peer', 'ctx', 'chat')
  expect(chat).not.toBe(first)
  expect(store.a2a('peer', 'ctx', 'chat')).toBe(chat)
  expect(store.a2a('peer', 'ctx', '')).toBe(first)
  store.ensure('s1', conversationMeta('Friday'))
  store.record('s1', {
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
    role: 'user',
    text: 'hello',
  })
  store.ensure('s2', conversationMeta('Friday'))
  closeWindows(db, space, 's1')
  expect(store.list().map((item) => item.id)).toEqual(['s2'])
  expect(() => store.read('s1')).toThrow('NOT_FOUND')
  expect(db.prepare('SELECT COUNT(*) AS n FROM session_messages_v1').get()).toEqual({ n: 0 })
  closeWindows(db, space)
  expect(store.list()).toEqual([])
  expect(db.prepare('SELECT COUNT(*) AS n FROM a2a_sessions_v1').get()).toEqual({ n: 0 })
  db.close()
})


test('opens an older message table and adds the addressee column', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE session_messages_v1(
    space TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
    sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, sender_kind TEXT NOT NULL,
    role TEXT NOT NULL, text TEXT NOT NULL, parts TEXT, at INTEGER NOT NULL,
    pending INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(space,session,seq), UNIQUE(space,session,id)
  ) STRICT;`)
  const store = openSessions(db, 'space', () => 1)
  store.ensure('s', {
    kind: 'human',
    title: 'Owner',
    participants: [
      { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
      { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
    ],
    members: [
      { actorId: 'owner', role: 'participant' },
      { actorId: 'Friday', role: 'participant' },
    ],
  })
  expect(
    store.record('s', {
      senderId: 'owner',
      senderName: 'Owner',
      senderKind: 'human',
      role: 'user',
      text: 'hi',
      to: 'Friday',
    }).to,
  ).toBe('Friday')
  expect(store.read('s')[0]!.to).toBe('Friday')
  db.close()
})
