import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { conversationMeta, openSessions } from '../../packages/being/src/conversations.js'
import { currentSessionProvider, sessionHistory } from '../../packages/being/src/sessions.js'
import { script } from '../script.js'

const scope = { tenant: 'local', owner: 'me', id: 'friday' }
const space = JSON.stringify(['local', 'me', 'friday'])
const turn = {
  audience: 'owner',
  session: 'current',
  event: 'lookup',
  user: 'Any new messages?',
} as const
const call = (name: string, args: Record<string, string> = {}) =>
  ({ kind: 'tool', action: { name, args } }) as const
const context = {
  scope: { tenant: 'local', principal: 'me', session: 'current', workspace: 'w', run: 'r' },
  executionId: 'e',
  operationId: 'o',
  signal: new AbortController().signal,
}
const tools = (db: DatabaseSync) =>
  sessionHistory(db, space, () => 0)
    .provider(() => {})
    .tools

test('the owner turn can list, inspect and read unified sessions after reopening SQLite', async () => {
  const db = new DatabaseSync(':memory:')
  let time = 100
  const options = { scope, now: () => ++time, allowance: { interactive: null } }
  const native = openBeing(db, options)
  const seed = script('hello back', 'private answer', 'other Being answer')
  await native.send(
    {
      ...turn,
      event: 'greeting',
      session: 'a2a-1',
      audience: 'peer',
      user: 'Hello from your teammate',
      contact: { id: 'teammate', name: 'Teammate', kind: 'agent' },
      parts: [{ text: 'Hello from your teammate' }],
    },
    seed.provider,
  )
  await native.send(
    { ...turn, event: 'previous', session: 'previous', user: 'private owner dialogue' },
    seed.provider,
  )
  await openBeing(db, { ...options, scope: { ...scope, id: 'other-being' } }).send(
    { ...turn, event: 'other', session: 'other-only', user: 'other Being secret' },
    seed.provider,
  )
  seed.verify()

  let peerId = ''
  const model = script(
    (input) => {
      expect(input.tools).toEqual(
        expect.arrayContaining(['session.list', 'session.read', 'session.members']),
      )
      expect(input.context).not.toContain('Hello from your teammate')
      return call('session.list', { cursor: '' })
    },
    (input) => {
      const { sessions } = JSON.parse(input.history[0]!.result)
      expect(sessions).toHaveLength(3)
      expect(sessions.map((session: { id: string }) => session.id)).not.toContain('other-only')
      const peer = sessions.find((session: { kind: string }) => session.kind === 'a2a')
      expect(peer).toEqual({
        id: expect.any(String),
        kind: 'a2a',
        title: 'Teammate',
        participants: [
          { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
          { kind: 'agent', id: 'teammate', name: 'Teammate', principalId: 'teammate' },
          { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
        ],
        members: [
          { actorId: 'Friday', role: 'participant' },
          { actorId: 'teammate', role: 'participant' },
          { actorId: 'owner', role: 'observer' },
        ],
        lastMessage: 'hello back',
        to: 'teammate',
        unread: 2,
        status: 'idle',
        updatedAt: expect.any(Number),
      })
      expect(sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'human',
            title: 'Owner',
            lastMessage: 'private answer',
          }),
          expect.objectContaining({
            kind: 'human',
            title: 'Owner',
            lastMessage: 'Any new messages?',
            status: 'running',
          }),
        ]),
      )
      peerId = peer.id
      return call('session.read', { session: peerId, before: '' })
    },
    (input) => {
      const { messages, nextBefore } = JSON.parse(input.history[1]!.result)
      expect(nextBefore).toBeNull()
      expect(messages).toEqual([
        expect.objectContaining({
          senderId: 'teammate',
          senderName: 'Teammate',
          senderKind: 'agent',
          role: 'user',
          text: 'Hello from your teammate',
          parts: [{ text: 'Hello from your teammate' }],
        }),
        expect.objectContaining({
          senderId: 'Friday',
          senderName: 'Friday',
          senderKind: 'agent',
          role: 'assistant',
          text: 'hello back',
        }),
      ])
      return call('session.members', { session: peerId })
    },
    (input) => {
      const data = JSON.parse(input.history[2]!.result)
      expect(data).toMatchObject({
        session: peerId,
        self: {
          kind: 'agent',
          id: 'Friday',
          name: 'Friday',
          principalId: 'owner',
          role: 'participant',
        },
      })
      expect(data.participants).toHaveLength(3)
      expect(data.members).toEqual([
        {
          actorId: 'Friday',
          role: 'participant',
          actor: { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
        },
        {
          actorId: 'teammate',
          role: 'participant',
          actor: { kind: 'agent', id: 'teammate', name: 'Teammate', principalId: 'teammate' },
        },
        {
          actorId: 'owner',
          role: 'observer',
          actor: { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
        },
      ])
      return { kind: 'text', text: 'Teammate sent a greeting' }
    },
  )
  const reopened = openBeing(db, options)
  expect(await reopened.send(turn, model.provider)).toMatchObject({
    output: 'Teammate sent a greeting',
  })
  model.verify()
  expect(
    db.prepare("SELECT 1 FROM message_v1 WHERE role='tool' AND content LIKE '%Teammate%'").get(),
  ).toBeUndefined()
  const foreign = script(
    () => call('session.read', { session: 'other-only', before: '' }),
    (input) => {
      expect(input.history[0]!.result).toContain('NOT_FOUND')
      expect(input.history[0]!.result).not.toContain('other Being secret')
      return { kind: 'text', text: 'inaccessible' }
    },
  )
  await reopened.send({ ...turn, event: 'foreign' }, foreign.provider)
  foreign.verify()
  const peer = script((input) => {
    expect(input.tools).not.toContain('session.list')
    expect(input.tools).not.toContain('session.read')
    expect(input.tools).not.toContain('session.members')
    expect(input.context ?? '').not.toContain('private owner dialogue')
    return { kind: 'text', text: 'peer reply' }
  })
  await reopened.send({ ...turn, audience: 'peer', event: 'peer' }, peer.provider)
  peer.verify()
  db.close()
})

test('session list pages unified summaries including goal, members and roles', async () => {
  const db = new DatabaseSync(':memory:')
  let time = 100
  const options = { scope, now: () => ++time, allowance: { interactive: null } }
  const person = openBeing(db, options)
  const model = script(...Array.from({ length: 11 }, () => 'answer'))
  for (let i = 0; i < 11; i++)
    await person.send({ ...turn, session: 's' + i, event: 'seed' + i }, model.provider)
  model.verify()
  person.sessions.ensure('goal-session', {
    ...conversationMeta('Friday'),
    goal: 'find lunch',
  })
  person.sessions.ensure('group-1', {
    kind: 'group',
    title: 'Project',
    participants: [
      { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
      { kind: 'agent', id: 'peer', name: 'Peer', principalId: 'peer' },
    ],
    members: [
      { actorId: 'Friday', role: 'observer' },
      { actorId: 'peer', role: 'participant' },
    ],
  })
  const [list, read, members] = tools(db)
  const first = JSON.parse(await list!.execute({ cursor: '' }, context))
  expect(first.sessions).toHaveLength(10)
  expect(first.nextCursor).toEqual(expect.any(String))
  expect(first.sessions[0]).toEqual({
    id: 'group-1',
    kind: 'group',
    title: 'Project',
    participants: [
      { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
      { kind: 'agent', id: 'peer', name: 'Peer', principalId: 'peer' },
    ],
    members: [
      { actorId: 'Friday', role: 'observer' },
      { actorId: 'peer', role: 'participant' },
    ],
    lastMessage: '',
    unread: 0,
    status: 'idle',
    updatedAt: expect.any(Number),
  })
  expect(first.sessions[1]).toMatchObject({ id: 'goal-session', goal: 'find lunch' })
  expect(first.sessions[2]).not.toHaveProperty('goal')
  const second = JSON.parse(await list!.execute({ cursor: first.nextCursor }, context))
  expect(second.sessions).toHaveLength(3)
  expect(second.nextCursor).toBeNull()
  expect(JSON.parse(await list!.execute({}, context))).toMatchObject({
    nextCursor: first.nextCursor,
  })

  const group = JSON.parse(await members!.execute({ session: 'group-1' }, context))
  expect(group.self).toMatchObject({ id: 'Friday', role: 'observer' })
  expect(group.members).toEqual([
    {
      actorId: 'Friday',
      role: 'observer',
      actor: { kind: 'agent', id: 'Friday', name: 'Friday', principalId: 'owner' },
    },
    {
      actorId: 'peer',
      role: 'participant',
      actor: { kind: 'agent', id: 'peer', name: 'Peer', principalId: 'peer' },
    },
  ])
  expect(JSON.parse(await read!.execute({ session: 's0', before: '' }, context))).toEqual({
    messages: [
      expect.objectContaining({ senderId: 'owner', role: 'user', text: 'Any new messages?' }),
      expect.objectContaining({ senderId: 'Friday', role: 'assistant', text: 'answer' }),
    ],
    nextBefore: null,
  })
  expect(JSON.parse(await read!.execute({ ref: 's0', before: '' }, context))).toMatchObject({
    nextBefore: null,
  })
  db.close()
})

test('session read pages newest messages with truncation and validates cursors and ids', async () => {
  const db = new DatabaseSync(':memory:')
  const options = { scope, now: () => 0, allowance: { interactive: null } }
  const person = openBeing(db, options)
  const model = script('x'.repeat(1600), 'second answer', 'third answer')
  for (let i = 0; i < 3; i++)
    await person.send({ ...turn, session: 'long', event: 'e' + i, user: 'message ' + i }, model.provider)
  model.verify()
  const [list, read, members] = tools(db)
  const newest = JSON.parse(await read!.execute({ session: 'long', before: '' }, context))
  expect(newest.messages).toHaveLength(4)
  expect(newest.messages.map((message: { text: string }) => message.text)).toEqual([
    'message 1',
    'second answer',
    'message 2',
    'third answer',
  ])
  expect(newest.messages[0]).toMatchObject({
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
    role: 'user',
    at: 0,
  })
  expect(newest.nextBefore).toBe('3')
  const older = JSON.parse(
    await read!.execute({ session: 'long', before: newest.nextBefore }, context),
  )
  expect(older.messages).toEqual([
    expect.objectContaining({ role: 'user', text: 'message 0' }),
    expect.objectContaining({
      role: 'assistant',
      text: 'x'.repeat(1500),
      truncated: true,
    }),
  ])
  expect(older.nextBefore).toBeNull()
  for (const cursor of ['bad', '1:', 'x:s', '01:s'])
    expect(() => list!.execute({ cursor }, context)).toThrow('INVALID_ARGUMENTS')
  for (const before of ['x', '0', '01'])
    expect(() => read!.execute({ session: 'long', before }, context)).toThrow('INVALID_ARGUMENTS')
  expect(() => read!.execute({ before: '' }, context)).toThrow('INVALID_ARGUMENTS')
  expect(() => read!.execute({ session: 'missing', before: '' }, context)).toThrow('NOT_FOUND')
  expect(() => members!.execute({}, context)).toThrow('INVALID_ARGUMENTS')
  expect(() => members!.execute({ session: 'missing' }, context)).toThrow('NOT_FOUND')
  db.close()
})

test('a stale owner turn cannot read from its old view', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, { scope, now: () => 1, allowance: { interactive: null } })
  const model = script(() => {
    person.grantTeam(true)
    return call('session.list', { cursor: '' })
  })
  expect(await person.send(turn, model.provider)).toMatchObject({ status: 'invalidated' })
  model.verify()
  db.close()
})


test('current session tools stay bound to one session and enforce participant rename', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, { scope, now: () => 5, allowance: { interactive: null } })
  const being = { kind: 'agent' as const, id: 'Friday', name: 'Friday', principalId: 'owner' }
  const peer = { kind: 'agent' as const, id: 'peer', name: 'Peer', principalId: 'peer' }
  const owner = { kind: 'human' as const, id: 'owner', name: 'Owner', principalId: 'owner' }
  person.sessions.ensure('a2a-1', {
    kind: 'a2a',
    title: 'Topic',
    participants: [being, peer, owner],
    members: [
      { actorId: 'Friday', role: 'participant' },
      { actorId: 'peer', role: 'participant' },
      { actorId: 'owner', role: 'observer' },
    ],
  })
  person.sessions.interject('a2a-1', 'owner note to Rio', 'Friday')
  person.sessions.interject('a2a-1', 'note to owner', 'owner')
  person.sessions.record('a2a-1', {
    senderId: 'peer',
    senderName: 'Peer',
    senderKind: 'agent',
    role: 'user',
    text: 'hi',
    to: 'Friday',
  })
  const store = openSessions(db, space, () => 5)
  const provider = currentSessionProvider(store, 'a2a-1', 'Friday', () => {})
  expect(provider.tools.map((tool) => tool.name)).toEqual(['session.current', 'session.rename'])
  const [current, rename] = provider.tools
  const data = JSON.parse(String(await current!.execute({}, context)))
  expect(data.session).toMatchObject({ id: 'a2a-1', kind: 'a2a', title: 'Topic' })
  expect(data.self).toMatchObject({ actor: { id: 'Friday' }, role: 'participant' })
  expect(data.ownerInterjections.map((message: { text: string }) => message.text)).toEqual([
    'owner note to Rio',
  ])
  expect(data.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: 'hi', to: 'Friday' }),
      expect.objectContaining({ text: 'note to owner', to: 'owner' }),
    ]),
  )
  expect(JSON.parse(String(await rename!.execute({ title: 'New title' }, context))).title).toBe(
    'New title',
  )
  expect(() => rename!.execute({ title: ' ' }, context)).toThrow('INVALID_INPUT')
  person.sessions.ensure('group-1', {
    kind: 'group',
    title: 'Group',
    participants: [being, peer],
    members: [
      { actorId: 'Friday', role: 'observer' },
      { actorId: 'peer', role: 'participant' },
    ],
  })
  expect(() =>
    currentSessionProvider(store, 'group-1', 'Friday', () => {}).tools[1]!.execute(
      { title: 'x' },
      context,
    ),
  ).toThrow('TOOL_FAILED')
  person.sessions.ensure('no-self', {
    kind: 'group',
    title: 'X',
    participants: [peer],
    members: [{ actorId: 'peer', role: 'participant' }],
  })
  expect(() =>
    currentSessionProvider(store, 'no-self', 'Friday', () => {}).tools[0]!.execute({}, context),
  ).toThrow('NOT_FOUND')
  person.sessions.ensure('no-role', {
    kind: 'group',
    title: 'Y',
    participants: [being],
    members: [],
  })
  expect(() =>
    currentSessionProvider(store, 'no-role', 'Friday', () => {}).tools[0]!.execute({}, context),
  ).toThrow('NOT_FOUND')
  expect(() =>
    currentSessionProvider(store, 'missing', 'Friday', () => {}).tools[0]!.execute({}, context),
  ).toThrow('NOT_FOUND')
  expect(() =>
    currentSessionProvider(store, 'a2a-1', 'Friday', () => {
      throw Error('STALE')
    }).tools[0]!.execute({}, context),
  ).toThrow('STALE')
  db.close()
})
