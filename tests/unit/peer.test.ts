import { expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { Body, ToolProvider } from 'fridai-sdk'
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

test('a peer meets the named Being without its persona, memories, team notes or inner state', async () => {
  const { person } = setup()
  const model = script('hello Bob')
  const before = person.psyche()
  const result = await person.send({ ...peer, user: 'hi', event: 'e' }, model.provider)
  expect(result).toMatchObject({ status: 'completed', output: 'hello Bob' })
  const [input] = model.inputs
  expect(JSON.stringify(input)).not.toContain('secret')
  expect(input!.tools).toEqual([])
  expect(input!.system).toContain('Friday')
  expect(input!.context).toContain('Bob')
  expect(input!.reasoningEffort).toBeUndefined()
  expect(person.psyche()).toEqual(before)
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
  for (const input of model.inputs) expect(input.previous).toEqual([])
  model.verify()
})

test('a host can restore the earlier turns of one conversation', async () => {
  const { person } = setup()
  const model = script('second')
  const history = [{ user: 'one', assistant: 'first' }]
  await person.send({ ...peer, user: 'two', event: 'e' }, model.provider, undefined, { history })
  expect(model.inputs[0]!.previous).toEqual(history)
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
