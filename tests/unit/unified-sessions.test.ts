import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const scope = { tenant: 'local', owner: 'me', id: 'friday' }
const options = {
  scope,
  identity: { name: 'Friday', gender: '', persona: 'reader' },
  now: () => 42,
  allowance: { interactive: null },
}
const beingActor = { kind: 'agent' as const, id: 'Friday', name: 'Friday', principalId: 'owner' }
const ownerActor = { kind: 'human' as const, id: 'owner', name: 'Owner', principalId: 'owner' }

test('human and A2A turns appear in the session index with normalized messages', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  const human = script('hello back')
  await person.send(
    { event: 'e1', audience: 'owner', session: 'human-1', user: 'hello' },
    human.provider,
  )
  human.verify()
  expect(person.sessions.list()).toEqual([
    {
      id: 'human-1',
      kind: 'human',
      title: 'Owner',
      participants: [ownerActor, beingActor],
      members: [
        { actorId: 'owner', role: 'participant' },
        { actorId: 'Friday', role: 'participant' },
      ],
      lastMessage: 'hello back',
      to: 'owner',
      unread: 1,
      status: 'idle',
      updatedAt: 42,
    },
  ])
  expect(person.sessions.read('human-1')).toEqual([
    {
      id: expect.any(String),
      senderId: 'owner',
      senderName: 'Owner',
      senderKind: 'human',
      role: 'user',
      text: 'hello',
      to: 'Friday',
      visibility: 'owner',
      at: 42,
    },
    {
      id: expect.any(String),
      senderId: 'Friday',
      senderName: 'Friday',
      senderKind: 'agent',
      role: 'assistant',
      text: 'hello back',
      to: 'owner',
      visibility: 'owner',
      at: 42,
    },
  ])
  expect(person.sessions.list()[0]!.unread).toBe(0)

  const parts = [{ text: 'question' }, { data: { image: 1 } }]
  const peer = script('peer answer')
  await person.send(
    {
      event: 'e2',
      audience: 'peer',
      session: 'a2a-1',
      user: 'question',
      contact: { id: 'peer-1', name: 'Peer', kind: 'agent' },
      parts,
    },
    peer.provider,
  )
  peer.verify()
  const a2a = person.sessions.list().find((item) => item.id === 'a2a-1')!
  expect(a2a).toMatchObject({ kind: 'a2a', title: 'Peer', lastMessage: 'peer answer' })
  expect(a2a.participants).toEqual([
    beingActor,
    { kind: 'agent', id: 'peer-1', name: 'Peer', principalId: 'peer-1' },
  ])
  expect(a2a.members).toEqual([
    { actorId: 'Friday', role: 'participant' },
    { actorId: 'peer-1', role: 'participant' },
    { actorId: 'owner', role: 'observer' },
  ])
  expect(person.sessions.read('a2a-1')[0]).toMatchObject({
    senderId: 'peer-1',
    senderName: 'Peer',
    senderKind: 'agent',
    role: 'user',
    text: 'question',
    parts,
  })

  const ownerContact = script('owner reply')
  await person.send(
    {
      event: 'e3',
      audience: 'owner',
      session: 'owner-contact',
      user: 'from owner',
      contact: { id: 'boss', name: 'BOSS', kind: 'human' },
    },
    ownerContact.provider,
  )
  ownerContact.verify()
  expect(person.sessions.list().find((item) => item.id === 'owner-contact')).toMatchObject({
    kind: 'human',
    title: 'Owner',
  })
  expect(person.sessions.read('owner-contact')[0]).toMatchObject({
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
  })

  const unnamed = script('named by contact')
  await person.send(
    {
      event: 'e4',
      audience: 'peer',
      session: 'a2a-noid',
      user: 'hello',
      contact: { name: 'Teammate', kind: 'agent' },
    },
    unnamed.provider,
  )
  unnamed.verify()
  expect(person.sessions.read('a2a-noid')[0]).toMatchObject({
    senderId: 'Teammate',
    senderName: 'Teammate',
  })

  person.endSession('human-1')
  expect(person.sessions.list().map((item) => item.id)).not.toContain('human-1')
  expect(() => person.sessions.read('human-1')).toThrow('NOT_FOUND')
  db.close()
})

test('owner interjections are recorded as owner messages and reach the next model request', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  person.sessions.ensure('s1', {
    kind: 'human',
    title: 'Owner',
    participants: [ownerActor, beingActor],
    members: [
      { actorId: 'owner', role: 'participant' },
      { actorId: 'Friday', role: 'participant' },
    ],
  })
  const injected = person.sessions.interject('s1', 'owner note')
  const model = script((input) => {
    expect(input.context).toContain('owner note')
    return { kind: 'text', text: 'saw note' }
  })
  await person.send(
    { event: 'e1', audience: 'owner', session: 's1', user: 'next' },
    model.provider,
  )
  model.verify()
  expect(person.sessions.read('s1')).toContainEqual(injected)
  expect(person.sessions.pending('s1')).toEqual([])
  db.close()
})

test('maintenance turns and deferred turns do not create session entries', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, { ...options, allowance: { maintenance: 200 } })
  const review = script('review')
  await person.maintain('sleep', review.provider)
  review.verify()
  expect(person.sessions.list()).toEqual([])
  const idle = script()
  expect(
    await person.send({ event: 'e1', audience: 'owner', session: 's1', user: 'hi' }, idle.provider),
  ).toEqual({ status: 'deferred', reason: 'budget' })
  expect(person.sessions.list()).toEqual([])
  db.close()
})

test('renaming a session persists across later turns', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  const model = script('first', 'second')
  await person.send(
    { event: 'e1', audience: 'owner', session: 's', user: 'one' },
    model.provider,
  )
  expect(person.sessions.rename('s', 'My project')).toMatchObject({
    id: 's',
    title: 'My project',
  })
  await person.send(
    { event: 'e2', audience: 'owner', session: 's', user: 'two' },
    model.provider,
  )
  model.verify()
  expect(person.sessions.list()[0]!.title).toBe('My project')
  expect(() => person.sessions.rename('missing', 'x')).toThrow('NOT_FOUND')
  expect(() => person.sessions.rename('s', 'x'.repeat(81))).toThrow('INVALID_INPUT')
  db.close()
})
