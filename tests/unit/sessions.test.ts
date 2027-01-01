import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const scope = { tenant: 'local', owner: 'me', id: 'friday' }
const turn = {
  audience: 'owner',
  session: 'current',
  event: 'lookup',
  user: 'Any new messages?',
} as const
const call = (name: string, args: Record<string, string> = {}) =>
  ({ kind: 'tool', action: { name, args } }) as const

test('the owner turn can discover and read a Being’s inbox across sessions after reopening SQLite', async () => {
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
      contact: { name: 'Teammate', kind: 'agent' },
    },
    seed.provider,
  )
  await native.send(
    { ...turn, event: 'previous', session: 'previous', user: 'private owner dialogue' },
    seed.provider,
  )
  await openBeing(db, { ...options, scope: { ...scope, id: 'other-being' } }).send(
    {
      ...turn,
      event: 'other',
      user: 'other Being secret',
    },
    seed.provider,
  )
  seed.verify()

  let ref = ''
  const model = script(
    (input) => {
      expect(input.tools).toEqual(expect.arrayContaining(['session.list', 'session.read']))
      expect(input.context).not.toContain('Hello from your teammate')
      return call('session.list', { cursor: '' })
    },
    (input) => {
      const { sessions } = JSON.parse(input.history[0]!.result)
      expect(sessions).toEqual([
        expect.objectContaining({ audience: 'owner', contact: null }),
        expect.objectContaining({
          audience: 'peer',
          contact: { name: 'Teammate', kind: 'agent' },
          updatedAt: expect.any(Number),
        }),
      ])
      ref = sessions[1].ref
      return call('session.read', { ref, before: '' })
    },
    (input) => {
      expect(JSON.parse(input.history[1]!.result)).toEqual({
        messages: [
          { role: 'user', text: 'Hello from your teammate', at: expect.any(Number) },
          { role: 'assistant', text: 'hello back', at: expect.any(Number) },
        ],
        nextBefore: null,
      })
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
    () => call('session.read', { ref: '3', before: '' }),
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
    expect(input.context ?? '').not.toContain('private owner dialogue')
    return { kind: 'text', text: 'peer reply' }
  })
  await reopened.send({ ...turn, audience: 'peer', event: 'peer' }, peer.provider)
  peer.verify()
  db.close()
})

test('session pages preserve legacy dialogue and omit deleted chats and tool content', async () => {
  const db = new DatabaseSync(':memory:')
  const options = { scope, now: () => 0, allowance: { interactive: null } }
  const person = openBeing(db, options)
  const model = script(...Array.from({ length: 12 }, () => 'answer'))
  for (let i = 0; i < 12; i++)
    await person.send({ ...turn, session: 's' + i, event: 'seed' + i }, model.provider)
  model.verify()
  // An old version wrote messages with no time or contact metadata.
  db.exec(`DELETE FROM dialogue_meta_v1;
    INSERT INTO message_v1 VALUES
      (12,3,3,'user',NULL,'earlier user'),
      (12,4,3,'tool','fs.read','tool secret'),
      (12,5,3,'assistant',NULL,'[Note from the host, not written by the assistant. This turn stopped before an answer. tool secret]'),
      (12,6,6,'user',NULL,'later user'),
      (12,7,6,'assistant',NULL,printf('%.*c',1600,'x'));`)
  person.endSession('s10')
  expect(db.prepare('SELECT 1 FROM window_v1 WHERE id=11').get()).toBeUndefined()
  const { sessionHistory } = await import('../../packages/being/src/sessions.js')
  const tools = sessionHistory(db, JSON.stringify(['local', 'me', 'friday']), () => 0).provider(
    () => {},
  ).tools
  const [list, read] = tools
  const context = {
    scope: { tenant: 'local', principal: 'me', session: 'current', workspace: 'w', run: 'r' },
    executionId: 'e',
    operationId: 'o',
    signal: new AbortController().signal,
  }
  const page1 = JSON.parse(await list!.execute({ cursor: '' }, context))
  expect(page1.sessions).toHaveLength(10)
  expect(page1.sessions[0]).toEqual({
    ref: '12',
    audience: 'owner',
    updatedAt: null,
    contact: null,
  })
  expect(page1.sessions.map((s: { ref: string }) => s.ref)).not.toContain('11')
  expect(JSON.parse(await list!.execute({ cursor: page1.nextCursor }, context))).toEqual({
    sessions: [{ ref: '1', audience: 'owner', updatedAt: null, contact: null }],
    nextCursor: null,
  })
  const newest = JSON.parse(await read!.execute({ ref: '12', before: '' }, context))
  expect(newest.messages).toEqual([
    { role: 'assistant', text: 'answer', at: null },
    { role: 'user', text: 'earlier user', at: null },
    { role: 'user', text: 'later user', at: null },
    { role: 'assistant', text: 'x'.repeat(1500), at: null, truncated: true },
  ])
  expect(newest.nextBefore).toBe('2')
  expect(
    JSON.parse(await read!.execute({ ref: '12', before: newest.nextBefore }, context)),
  ).toEqual({
    messages: [{ role: 'user', text: turn.user, at: null }],
    nextBefore: null,
  })
  expect(() => list!.execute({ cursor: 'bad' }, context)).toThrow('INVALID_ARGUMENTS')
  expect(() => read!.execute({ ref: '11', before: '' }, context)).toThrow('NOT_FOUND')
  for (const bad of ['x', '0', '01'])
    expect(() => read!.execute({ ref: bad, before: '' }, context)).toThrow('INVALID_ARGUMENTS')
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
