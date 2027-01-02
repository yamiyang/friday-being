import { expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { Body, ToolProvider } from '@kinyo/harness'
import { createBodyAuthority, openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const scope = { tenant: 'local', owner: 'self', id: 'friday' }
const identity = { name: 'Friday', gender: 'secret-gender', persona: 'secret-persona' }
const bob = { name: 'Bob', kind: 'human' } as const
const peer = { audience: 'peer', session: 'bob', contact: bob } as const
const write = { name: 'fs.write', args: { path: 'a.txt', content: 'x' } }
function setup() {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, {
    scope,
    identity,
    now: () => 1,
    allowance: { interactive: 4096 },
    steps: 3,
    learnFromOwner: true,
    teamNotes: [
      {
        id: 'rule',
        source: 'team',
        label: 'secret-rule',
        detail: 'x',
        status: 'verified',
        proof: 'p',
        revision: 1,
        at: 1,
      },
    ],
  })
  person.record({
    id: 'note',
    event: 'note',
    source: 'note',
    label: 'secret-note',
    detail: 'private',
    expected: 0,
    status: 'claim',
  })
  person.grantTeam(true)
  return { db, person }
}

test('a peer meets the named Being with the same tools and can read its memory', async () => {
  const { person } = setup()
  const model = script(
    (input) => {
      const line = input.context!.split('\n').find((row) => row.includes('"id":"memory:directory"'))!
      const entries = JSON.parse(JSON.parse(line).content) as { label: string; ref: string }[]
      expect(entries[0]!.label).toBe('secret-note')
      return { kind: 'tool', action: { name: 'memory.read', args: { ref: entries[0]!.ref } } }
    },
    (input) => {
      expect(input.history[0]!.result).toContain('private')
      return { kind: 'text', text: 'hello Bob' }
    },
  )
  const before = person.psyche()
  const result = await person.send({ ...peer, user: 'hi', event: 'e' }, model.provider)
  expect(result).toMatchObject({ status: 'completed', output: 'hello Bob' })
  const [input] = model.inputs
  expect(input!.tools).toEqual(
    expect.arrayContaining([
      'memory.read',
      'introspect',
      'session.list',
      'session.read',
      'session.members',
      'session.current',
      'session.rename',
    ]),
  )
  expect(input!.system).toContain('Friday')
  expect(input!.system).not.toContain('secret-persona')
  expect(input!.context).toContain('Bob')
  expect(input!.context).toContain('secret-note')
  expect(input!.reasoningEffort).toBeDefined()
  expect(person.psyche()).not.toEqual(before)
  model.verify()
})

test('peers never see the conversation of the owner or of each other', async () => {
  const { person } = setup()
  const model = script('a', 'b', 'c', 'd')
  await person.send(
    { audience: 'owner', session: 'desk', user: 'my-plan', event: '1' },
    model.provider,
  )
  await person.send({ ...peer, user: 'from-bob', event: '2' }, model.provider)
  await person.send({ ...peer, session: 'eve', user: 'from-eve', event: '3' }, model.provider)
  await person.send(
    { audience: 'owner', session: 'desk', user: 'again', event: '4' },
    model.provider,
  )
  const own = [{ user: 'my-plan', assistant: 'a' }]
  expect(model.inputs.map(({ previous }) => previous)).toEqual([[], [], [], own])
  model.verify()
})

test('a conversation with a peer continues after a restart until its text must go', async () => {
  const { db, person } = setup()
  const model = script('first', 'second', 'third')
  await person.send({ ...peer, user: 'one', event: '1' }, model.provider)
  const again = openBeing(db, { scope, identity, now: () => 1, steps: 3 })
  await again.send({ ...peer, user: 'two', event: '2' }, model.provider)
  expect(model.inputs[1]!.previous).toEqual([{ user: 'one', assistant: 'first' }])
  // The owner takes a fact back. Its traces in every conversation go with it.
  again.forget('note', 1)
  await again.send({ ...peer, user: 'three', event: '3' }, model.provider)
  expect(model.inputs[2]!.previous).toEqual([])
  model.verify()
})

test('the host decides whether a peer turn may use a Body', async () => {
  const { person } = setup()
  const body: Body = {
    id: 'studio',
    capabilities: async () => ['fs.write'],
    async *execute({ executionId }) {
      yield { type: 'completed', executionId, result: 'written' }
    },
    inspect: async (executionId) => ({ status: 'unknown', executionId }),
    cancel: async () => {},
  }
  const owner = { tenant: 'local', workspace: 'cwd', principal: person.principal, session: 'desk' }
  const grant = createBodyAuthority(body, owner, () => 1).issue({
    relationship: 'private',
    principal: person.principal,
    session: 'bob',
    capabilities: ['fs.write'],
  })
  const call = () => ({ kind: 'tool' as const, action: write })
  const model = script(call, 'done')
  const result = await person.send({ ...peer, user: 'go', event: 'e' }, model.provider, undefined, {
    grant,
  })
  expect(result).toMatchObject({ status: 'completed', output: 'done' })
  model.verify()
})

test('host tools join a turn and a write still needs the host review', async () => {
  const { person } = setup()
  const sent: string[] = []
  const tools: ToolProvider[] = [
    {
      name: 'contacts',
      version: '1',
      tools: [
        {
          name: 'contact.send',
          fields: ['text'],
          write: true,
          approval: true,
          execute({ text }) {
            sent.push(text!)
            return 'sent'
          },
        },
      ],
    },
  ]
  const call = () => ({
    kind: 'tool' as const,
    action: { name: 'contact.send', args: { text: 'hi' } },
  })
  const owner = { audience: 'owner', session: 'desk', user: 'tell Bob' } as const
  const model = script(call, 'done', call)
  const allowed = { tools, review: async () => true }
  await person.send({ ...owner, event: '1' }, model.provider, undefined, allowed)
  expect(sent).toEqual(['hi'])
  await person.send({ ...owner, event: '2' }, model.provider, undefined, { tools })
  expect(sent).toEqual(['hi'])
  model.verify()
})


test('a peer reads and renames only its current session through the bound tools', async () => {
  const { person } = setup()
  const model = script(
    (input) => {
      expect(input.tools).toEqual(
        expect.arrayContaining(['session.current', 'session.rename', 'session.list']),
      )
      return { kind: 'tool', action: { name: 'session.current', args: {} } }
    },
    (input) => {
      const result = JSON.parse(input.history[0]!.result)
      expect(result.session.title).toBe('Bob')
      expect(result.self.role).toBe('participant')
      return { kind: 'tool', action: { name: 'session.rename', args: { title: 'Trip' } } }
    },
    'done',
  )
  const result = await person.send({ ...peer, user: 'hi', event: 'e' }, model.provider)
  expect(result).toMatchObject({ status: 'completed', output: 'done' })
  expect(person.sessions.get('bob')!.title).toBe('Trip')
  model.verify()
})


test('a peer tool call notices a policy change during the turn', async () => {
  const { person } = setup()
  const model = script(
    () => {
      person.grantTeam(false)
      return { kind: 'tool', action: { name: 'session.current', args: {} } }
    },
    'done',
  )
  const result = await person.send({ ...peer, user: 'hi', event: 'e' }, model.provider)
  expect(result).toMatchObject({ status: 'invalidated' })
  expect(model.inputs).toHaveLength(1)
})
