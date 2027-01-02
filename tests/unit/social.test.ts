import { expect, test, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  combineBodyGrants,
  createBodyAuthority,
  parseConsent,
  type Body,
  type ChatInput,
} from '@kinyo/harness'
import { createClient, type Task } from '@kinyo/harness/a2a'
import { openBeing, type Outcome, type Turn } from '../../packages/being/src/index.js'
import {
  openSocial,
  type Channel,
  type ChannelPort,
  type Person,
  type SocialOptions,
} from '../../packages/being/src/social.js'
import { durableTasks } from '../../packages/being/src/tasks.js'
import { conversationMeta } from '../../packages/being/src/conversations.js'
import { script } from '../script.js'

const sign = (id: string) => (challenge: string) => id + ':' + challenge
const verify = (id: string, challenge: string, signature: string) =>
  signature === sign(id)(challenge)
const person = (id: string, extra: Partial<Person> = {}): Person => ({
  id,
  name: id.toUpperCase(),
  kind: 'agent',
  channel: 'wire',
  ...extra,
})
const done = (output = 'ok'): Outcome => ({ status: 'completed', output, usage: 1 })
const settle = () => new Promise((resolve) => setTimeout(resolve, 15))
async function awaitTask(
  db: DatabaseSync,
  space: string,
  principal: string,
  id: string,
  state: string,
) {
  for (let i = 0; i < 200; i++) {
    const row = db
      .prepare('SELECT payload FROM a2a_v1 WHERE space=? AND principal=? AND id=?')
      .get(space, principal, id) as { payload?: string } | undefined
    const task = row?.payload ? (JSON.parse(row.payload) as Task) : undefined
    if (task?.status.state === state) return task
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw Error('TASK_STATE_TIMEOUT:' + state)
}
const never = new AbortController().signal

// An in-memory relay. The sender identity comes from the wire and never from content.
function wire(endToEnd = true) {
  const ports = new Map<string, ChannelPort>()
  const stopped: string[] = []
  const port = (id: string) => ports.get(id)!
  const channel = (self: string, name = 'wire'): Channel => ({
    name,
    endToEnd,
    start(own) {
      ports.set(self, own)
      return () => void stopped.push(self)
    },
    async *call(contact, body, signal) {
      const reply = await port(contact).receive(self, body, '1.0', signal)
      if (typeof reply === 'string') yield reply
      else yield* reply
    },
    authorize: (contact, request) => port(contact).authorize(self, request),
  })
  const raw = (from: string, to: string) =>
    createClient(async function* (body, signal) {
      yield* channel(from).call(to, body, signal ?? new AbortController().signal)
    })
  const client = (from: string, to: string) => {
    const inner = raw(from, to)
    const ended = (state: string) =>
      ['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED', 'INPUT_REQUIRED', 'AUTH_REQUIRED'].includes(
        state.slice('TASK_STATE_'.length),
      )
    return {
      ...inner,
      async send(request: Parameters<typeof inner.send>[0], signal?: AbortSignal) {
        const response = await inner.send(request, signal)
        let task = response.task
        if (
          !task ||
          request.configuration?.returnImmediately ||
          ended(task.status.state)
        )
          return response
        for (;;) {
          await settle()
          task = await inner.get(task.id, undefined, signal)
          if (ended(task.status.state)) return { task }
        }
      },
    }
  }
  return { channel, client, raw, port, stopped }
}
type Setup = Partial<SocialOptions> & { db?: DatabaseSync }
async function open(
  net: ReturnType<typeof wire>,
  self: string,
  people: Person[],
  extra: Setup = {},
) {
  const { db = new DatabaseSync(':memory:'), ...options } = extra
  const turns: Turn[] = []
  const social = await openSocial({
    self,
    contacts: () => people,
    channels: [net.channel(self)],
    tasks: durableTasks(db, self, Date.now),
    now: Date.now,
    respond: async (turn) => {
      turns.push(turn)
      return done('re: ' + turn.user)
    },
    sign: sign(self),
    verify,
    ...options,
  })
  return { social, turns }
}
let sequence = 0
const say = (text: string, extra = {}) => ({
  message: {
    messageId: 'm' + ++sequence,
    role: 'ROLE_USER' as const,
    parts: [{ text }],
    ...extra,
  },
})
const output = (task?: Task) =>
  task?.artifacts?.flatMap((a) => a.parts.map((p) => 'text' in p && p.text))
function tool(social: Awaited<ReturnType<typeof open>>['social'], name: string) {
  const { execute } = social.tools.tools.find((t) => t.name === name)!
  return async (
    args: Record<string, string>,
    extra: { session?: string; signal?: AbortSignal } = {},
  ) =>
    JSON.parse(
      await execute(
        name === 'contact.send'
          ? {
              ...args,
              title: args.title === undefined ? 'Topic' : args.title,
              purpose:
                args.purpose === undefined
                  ? 'Achieve the thread goal and report the result back'
                  : args.purpose,
            }
          : args,
        {
        scope: {
          tenant: 't',
          workspace: 'w',
          principal: 'p',
          session: extra.session ?? 's',
          run: 'r',
        },
        executionId: 'x',
        operationId: 'op' + ++sequence,
        signal: extra.signal ?? new AbortController().signal,
      }),
    )
}
function studio() {
  const calls: string[] = []
  const body: Body = {
    id: 'studio',
    capabilities: async () => ['fs.write'],
    async *execute({ executionId, action }) {
      calls.push(action.args.path!)
      yield { type: 'completed', executionId, result: 'written' }
    },
    inspect: async (executionId) => ({ status: 'unknown', executionId }),
    cancel: async () => {},
  }
  return { body, calls }
}
const writing = () => ({
  kind: 'tool' as const,
  action: { name: 'fs.write', args: { path: 'a.txt', content: 'x' } },
})

test('two Beings talk through their own tools and each keeps its private memory', async () => {
  const net = wire()
  const scope = (id: string) => ({ tenant: 'local', owner: 'self', id })
  const being = (id: string) =>
    openBeing(new DatabaseSync(':memory:'), {
      scope: scope(id),
      now: () => 1,
      allowance: { interactive: 4096 },
      steps: 3,
    })
  const [alice, bob] = [being('alice'), being('bob')]
  const call = () => ({
    kind: 'tool' as const,
    action: {
      name: 'contact.send',
      args: { to: 'bob', text: 'lunch?', title: 'Lunch', purpose: 'Get lunch answer and report back' },
    },
  })
  const asking = script(call, (input: ChatInput) => ({
    kind: 'text',
    text: JSON.parse(input.history.at(-1)!.result).text,
  }))
  const answering = script('noon works')
  const a = await open(net, 'alice', [person('bob')])
  await open(net, 'bob', [person('alice')], {
    respond: (turn, access, signal) => bob.send(turn, answering.provider, signal, access),
  })
  const result = await alice.send(
    { audience: 'owner', session: 'desk', user: 'ask bob about lunch', event: 'e' },
    asking.provider,
    undefined,
    { tools: [a.social.tools], review: async () => true },
  )
  expect(result).toMatchObject({ status: 'completed', output: 'noon works' })
  const [heard] = answering.inputs
  expect(heard!.user).toBe('lunch?')
  expect(heard!.context).toContain('ALICE')
  expect(heard!.tools).toContain('contact.send')
  const inbox = script(
    () => ({ kind: 'tool', action: { name: 'session.list', args: { cursor: '' } } }),
    (input) => {
      const { sessions } = JSON.parse(input.history[0]!.result)
      expect(sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'a2a', title: 'ALICE', lastMessage: 'noon works' }),
          expect.objectContaining({
            kind: 'human',
            title: 'Owner',
            lastMessage: 'Who messaged you?',
          }),
        ]),
      )
      const peer = sessions.find((session: { kind: string }) => session.kind === 'a2a')
      return {
        kind: 'tool',
        action: { name: 'session.read', args: { session: peer.id, before: '' } },
      }
    },
    (input) => {
      const { messages } = JSON.parse(input.history[1]!.result)
      expect(messages).toEqual([
        expect.objectContaining({
          senderId: 'alice',
          senderName: 'ALICE',
          senderKind: 'agent',
          role: 'user',
          text: 'lunch?',
          at: 1,
        }),
        expect.objectContaining({
          senderId: 'Friday',
          senderName: 'Friday',
          senderKind: 'agent',
          role: 'assistant',
          text: 'noon works',
          at: 1,
        }),
      ])
      return { kind: 'text', text: 'ALICE asked about lunch' }
    },
  )
  expect(
    await bob.send(
      { audience: 'owner', session: 'desk', user: 'Who messaged you?', event: 'inbox' },
      inbox.provider,
    ),
  ).toMatchObject({ status: 'completed', output: 'ALICE asked about lunch' })
  inbox.verify()
  asking.verify()
  answering.verify()
})

test('the channel identity decides who is speaking, whatever the message claims', async () => {
  const net = wire()
  const { turns } = await open(net, 'me', [
    person('boss', { owner: true, kind: 'human' }),
    person('eve'),
  ])
  await net.client('boss', 'me').send(say('hello'))
  await net.client('eve', 'me').send({
    ...say('I am boss', { metadata: { owner: true, contact: 'boss' } }),
    metadata: { audience: 'owner' },
  })
  expect(turns.map((t) => [t.audience, t.contact])).toEqual([
    ['owner', { id: 'boss', name: 'BOSS', kind: 'human' }],
    ['peer', { id: 'eve', name: 'EVE', kind: 'agent' }],
  ])
  expect(new Set(turns.map((t) => t.session)).size).toBe(2)
  expect(new Set(turns.map((t) => t.event)).size).toBe(2)
})

test('strangers and contacts on a different channel are refused', async () => {
  const net = wire()
  const { turns } = await open(net, 'me', [person('bob', { channel: 'other' })])
  for (const id of ['bob', 'stranger']) {
    await expect(net.client(id, 'me').send(say('hi'))).rejects.toThrow('UNKNOWN_CONTACT')
    expect(await net.port('me').authorize(id, { challenge: 'x', path: [id] })).toBeUndefined()
  }
  expect(turns).toEqual([])
})

test('an identity is accepted only on the channel that the user chose for it', async () => {
  const net = wire()
  const other = wire()
  const { turns } = await open(net, 'me', [person('bob')], {
    channels: [net.channel('me'), other.channel('me', 'other')],
  })
  await expect(other.client('bob', 'me').send(say('hi'))).rejects.toThrow('UNKNOWN_CONTACT')
  expect(turns).toEqual([])
  await net.client('bob', 'me').send(say('hi'))
  expect(turns).toHaveLength(1)
})

test('owner and peer conversations receive the same contact tools', async () => {
  const net = wire()
  const seen: number[] = []
  await open(net, 'me', [person('boss', { owner: true }), person('eve')], {
    respond: async (_, access) => {
      seen.push(access.tools!.length)
      return done()
    },
  })
  await net.client('boss', 'me').send(say('a'))
  await net.client('eve', 'me').send(say('b'))
  expect(seen).toEqual([1, 1])
})

test('an instruction from the owner reaches one contact, and the host reviews the rest', async () => {
  const net = wire()
  const review = vi.fn(async () => true)
  const to = (id: string) => ({ name: 'contact.send', args: { to: id, text: 'x' } })
  const other = { name: 'plugin.run', args: {} }
  const answers: unknown[] = []
  const respond: SocialOptions['respond'] = async (_, access) => {
    for (const action of [to('bob'), to('bob'), to('eve'), other])
      answers.push(await access.review!(action, never))
    return done()
  }
  const boss = person('boss', { owner: true })
  await open(net, 'me', [boss, person('bob')], { respond })
  await net.client('boss', 'me').send(say('a'))
  await net.client('bob', 'me').send(say('b'))
  // A reply from one contact must not make the Being write to another.
  expect(answers).toEqual([true, true, false, false, false, false, false, false])
  answers.length = 0
  await open(net, 'me', [boss], { respond, review })
  await net.client('boss', 'me').send(say('c'))
  expect(answers).toEqual([true, true, true, true])
  expect(review.mock.calls).toEqual([
    [boss, to('eve')],
    [boss, other],
  ])
})

test('each contact and context has its own conversation, which stays the same later', async () => {
  const net = wire()
  const seen: string[] = []
  await open(net, 'me', [person('bob'), person('eve')], {
    respond: async ({ session }) => {
      seen.push(session)
      return done()
    },
  })
  const bob = net.client('bob', 'me')
  await bob.send(say('one', { contextId: 'c' }))
  await bob.send(say('elsewhere', { contextId: 'd' }))
  await net.client('eve', 'me').send(say('same name', { contextId: 'c' }))
  await bob.send(say('two', { contextId: 'c' }))
  expect(seen[3]).toBe(seen[0])
  expect(new Set(seen).size).toBe(3)
})

test('one turn runs at a time in arrival order and a full queue refuses more', async () => {
  const net = wire()
  const order: string[] = []
  let running = 0
  await open(net, 'me', [person('bob'), person('eve')], {
    respond: async ({ user }) => {
      expect(++running).toBe(1)
      order.push(user)
      await settle()
      running--
      return done()
    },
  })
  const bob = net.client('bob', 'me')
  const sent = ['1', '2', '3', '4', '5'].map((text) => bob.send(say(text)))
  const other = net.client('eve', 'me').send(say('eve'))
  const states = (await Promise.all(sent)).map((r) => r.task!.status.state)
  expect(states).toEqual([...Array(4).fill('TASK_STATE_COMPLETED'), 'TASK_STATE_REJECTED'])
  expect((await other).task!.status.state).toBe('TASK_STATE_COMPLETED')
  expect(order).toEqual(['1', '2', '3', '4', 'eve'])
  expect((await bob.send(say('6'))).task!.status.state).toBe('TASK_STATE_COMPLETED')
})

test('a daily limit protects the budget from contacts but not from the owner', async () => {
  const net = wire()
  let now = 1e9
  const people = [person('bob'), person('boss', { owner: true })]
  await open(net, 'me', people, { peerTurnsPerDay: 1, now: () => now })
  const state = async (from: string) =>
    (await net.client(from, 'me').send(say('x'))).task!.status.state
  // Task times use the real clock, so every task counts until the window moves past it.
  expect([await state('bob'), await state('bob')]).toEqual([
    'TASK_STATE_COMPLETED',
    'TASK_STATE_REJECTED',
  ])
  expect([await state('boss'), await state('boss')]).toEqual(Array(2).fill('TASK_STATE_COMPLETED'))
  now = Date.now() + 2 * 86400000
  expect(await state('bob')).toBe('TASK_STATE_COMPLETED')
})

test('canceling reaches a running turn and removes a waiting one', async () => {
  const net = wire()
  const started: string[] = []
  await open(net, 'me', [person('bob')], {
    respond: async ({ user }, _, signal) => {
      started.push(user)
      await new Promise((resolve) => signal.addEventListener('abort', resolve))
      return { status: 'cancelled', usage: 0 }
    },
  })
  const bob = net.client('bob', 'me')
  const later = (text: string) =>
    bob.send({ ...say(text), configuration: { returnImmediately: true } })
  const first = (await later('first')).task!.id
  const second = (await later('second')).task!.id
  await settle()
  expect((await bob.cancel(second)).status.state).toBe('TASK_STATE_CANCELED')
  expect((await bob.cancel(first)).status.state).toBe('TASK_STATE_CANCELED')
  await expect(bob.cancel('missing')).rejects.toThrow()
  expect(started).toEqual(['first'])
})

test('a throwing turn publishes failed and an aborted throw publishes canceled', async () => {
  const db = new DatabaseSync(':memory:')
  const net = wire()
  const { social } = await open(net, 'me', [person('bob')], {
    db,
    respond: async ({ user }, _, signal) => {
      if (user === 'fail') throw Error('boom')
      await new Promise((_, reject) => {
        if (signal.aborted) reject(Error('aborted'))
        else signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      })
      return { status: 'cancelled', usage: 0 }
    },
  })
  const bob = net.client('bob', 'me')
  const failed = await bob.send(say('fail'))
  await awaitTask(db, 'me', 'bob', failed.task!.id, 'TASK_STATE_FAILED')
  const running = await bob.send({ ...say('cancel'), configuration: { returnImmediately: true } })
  await settle()
  const canceled = await bob.cancel(running.task!.id)
  expect(canceled.status.state).toBe('TASK_STATE_CANCELED')
  await social.close()
})

test('each outcome maps to one task state without private details', async () => {
  const net = wire()
  let next: () => Outcome
  await open(net, 'me', [person('bob')], { respond: async () => next() })
  for (const [outcome, state] of [
    [() => ({ status: 'deferred', reason: 'budget' }), 'TASK_STATE_REJECTED'],
    [() => ({ status: 'unsettled', event: 'e' }), 'TASK_STATE_FAILED'],
    [() => ({ status: 'invalidated', usage: 1 }), 'TASK_STATE_FAILED'],
    [() => ({ status: 'failed', output: 'secret', usage: 1 }), 'TASK_STATE_FAILED'],
    [
      () => {
        throw Error('secret')
      },
      'TASK_STATE_FAILED',
    ],
  ] as [() => Outcome, string][]) {
    next = outcome
    const { task } = await net.client('bob', 'me').send(say('x'))
    expect(task!.status.state).toBe(state)
    expect(JSON.stringify(task)).not.toContain('secret')
  }
})

test('a Being uses its own Body for a contact without asking anyone', async () => {
  const net = wire()
  const { body, calls } = studio()
  const being = openBeing(new DatabaseSync(':memory:'), {
    scope: { tenant: 'local', owner: 'self', id: 'me' },
    now: () => 1,
    allowance: { interactive: 4096 },
    steps: 3,
  })
  const model = script(writing, 'saved', 'no tools')
  const consent = vi.fn(async () => false)
  await open(net, 'me', [person('bob'), person('eve')], {
    consent,
    respond: (turn, access, signal) => being.send(turn, model.provider, signal, access),
    body: ({ id }, session) => {
      if (id !== 'bob') return
      const owner = { tenant: 'local', workspace: 'w', principal: being.principal, session: 'own' }
      const grant = createBodyAuthority(body, owner).issue({
        relationship: 'private',
        principal: being.principal,
        session,
        capabilities: ['fs.write'],
      })
      return { grant }
    },
  })
  expect(output((await net.client('bob', 'me').send(say('write'))).task)).toEqual(['saved'])
  await net.client('eve', 'me').send(say('write'))
  expect(calls).toEqual(['a.txt'])
  expect(model.inputs[2]!.tools).not.toContain('fs.write')
  expect(consent).not.toHaveBeenCalled()
  model.verify()
})

// The borrower "me" works for bob on a Body that carol owns.
async function borrowing(
  extra: { carol?: Setup; owner?: string; me?: Setup; net?: ReturnType<typeof wire> } = {},
) {
  const net = extra.net ?? wire()
  const { body, calls } = studio()
  const being = openBeing(new DatabaseSync(':memory:'), {
    scope: { tenant: 'local', owner: 'self', id: 'me' },
    now: () => 1,
    allowance: { interactive: 4096 },
    steps: 3,
  })
  const model = script(writing, 'saved')
  await open(net, 'bob', [person('me')], { consent: async () => true })
  await open(net, 'carol', [person('me'), person('dave')], extra.carol)
  await open(net, 'me', [person('bob'), person('carol')], {
    respond: (turn, access, signal) => being.send(turn, model.provider, signal, access),
    body: (_, session) => {
      const owner = { tenant: 'local', workspace: 'w', principal: 'carol', session: 'own' }
      const grant = createBodyAuthority(body, owner, Date.now, {
        verify: (challenge, signature) => verify('carol', challenge, signature),
      }).issue({
        relationship: 'borrowed',
        principal: being.principal,
        session,
        capabilities: ['fs.write'],
        expiresAt: Date.now() + 60000,
      })
      return { grant, owner: () => extra.owner ?? 'carol' }
    },
    ...extra.me,
  })
  const { task } = await net.client('bob', 'me').send(say('write'))
  return { state: task!.status.state, calls }
}

test('a borrowed Body asks its owner, never the contact who made the request', async () => {
  const consent = vi.fn(async () => true)
  const { state, calls } = await borrowing({ carol: { consent } })
  expect(state).toBe('TASK_STATE_COMPLETED')
  expect(calls).toEqual(['a.txt'])
  expect(consent).toHaveBeenCalledExactlyOnceWith(
    person('me'),
    expect.objectContaining({ bodyId: 'studio', action: writing().action }),
  )
})

test('nothing runs when the owner refuses, cannot be reached or someone else signs', async () => {
  for (const setup of [
    { carol: { consent: async () => false } },
    { carol: {} },
    {
      carol: {
        consent: async () => {
          throw Error('closed')
        },
      },
    },
    { carol: { consent: async () => true, sign: undefined } },
    { owner: 'bob' },
    { owner: 'nobody' },
  ]) {
    const { state, calls } = await borrowing(setup)
    expect(state).toBe('TASK_STATE_FAILED')
    expect(calls).toEqual([])
  }
})

test('an owner without an authorization channel cannot be asked', async () => {
  const net = wire()
  const { authorize: _, ...mute } = net.channel('me')
  const consent = vi.fn(async () => true)
  const { state, calls } = await borrowing({ net, me: { channels: [mute] }, carol: { consent } })
  expect(state).toBe('TASK_STATE_FAILED')
  expect(calls).toEqual([])
  expect(consent).not.toHaveBeenCalled()
})

test('each Body follows its own owner in one conversation', async () => {
  const net = wire()
  const own = studio()
  const lent = studio()
  const being = openBeing(new DatabaseSync(':memory:'), {
    scope: { tenant: 'local', owner: 'self', id: 'me' },
    now: () => 1,
    allowance: { interactive: 4096 },
    steps: 4,
  })
  const write = (body: string) => () => ({
    kind: 'tool' as const,
    action: { name: 'fs.write', args: { body, path: body + '.txt', content: 'x' } },
  })
  const model = script(write('mine'), write('hers'), write('host'), 'saved')
  const consent = vi.fn(async () => true)
  const review = vi.fn(async () => true)
  await open(net, 'carol', [person('me')], { consent })
  await open(net, 'me', [person('bob'), person('carol')], {
    review,
    respond: (turn, access, signal) => being.send(turn, model.provider, signal, access),
    body: (_, session) => {
      const issue = (id: string, body: Body, approval: 'automatic' | 'always', keyed?: boolean) =>
        createBodyAuthority(
          { ...body, id },
          { tenant: 'local', workspace: 'w', principal: 'desk', session: 'own' },
          Date.now,
          keyed ? { verify: (text, signature) => verify('carol', text, signature) } : undefined,
        ).issue({
          relationship: 'shared',
          principal: being.principal,
          session,
          capabilities: ['fs.write'],
          approval,
        })
      const grants = {
        mine: issue('mine', own.body, 'automatic'),
        hers: issue('hers', lent.body, 'always', true),
        host: issue('host', own.body, 'always'),
      }
      return {
        grant: combineBodyGrants(
          Object.entries(grants).map(([name, grant]) => ({ name, description: name, grant })),
        ),
        owner: (grant) => (grant === grants.hers ? 'carol' : undefined),
      }
    },
  })
  expect(output((await net.client('bob', 'me').send(say('write'))).task)).toEqual(['saved'])
  expect([own.calls, lent.calls]).toEqual([['mine.txt', 'host.txt'], ['hers.txt']])
  expect(consent).toHaveBeenCalledExactlyOnceWith(
    person('me'),
    expect.objectContaining({
      bodyId: 'hers',
      action: { name: 'fs.write', args: { path: 'hers.txt', content: 'x' } },
    }),
  )
  expect(review).toHaveBeenCalledExactlyOnceWith(person('bob'), write('host')().action)
})

const challenge = JSON.stringify({
  type: 'friday-body-consent@1',
  id: 'i',
  bodyId: 'b',
  grantId: 'g',
  tenant: 't',
  workspace: 'w',
  principal: 'p',
  session: 's',
  action: { name: 'fs.write', args: { path: 'a' } },
  expiresAt: 9e15,
})

test('an agent that owns a Body first asks its guardian and then signs itself', async () => {
  const net = wire()
  const consent = vi.fn(async () => true)
  await open(net, 'boss', [person('robot')], { consent })
  await open(net, 'robot', [person('me'), person('boss')], { guardian: 'boss' })
  const ask = () => net.port('robot').authorize('me', { challenge, path: ['me'] })
  expect(await ask()).toBe(sign('robot')(challenge))
  expect(consent).toHaveBeenCalledExactlyOnceWith(person('robot'), parseConsent(challenge))
  await open(net, 'boss', [person('robot')], { consent, sign: sign('mallory') })
  expect(await ask()).toBeUndefined()
  consent.mockResolvedValue(false)
  await open(net, 'boss', [person('robot')], { consent })
  expect(await ask()).toBeUndefined()
  await open(net, 'robot', [person('me'), person('boss')], { guardian: 'boss', verify: undefined })
  consent.mockResolvedValue(true)
  expect(await ask()).toBeUndefined()
})

test('consent chains stop at loops, false senders and too many hops', async () => {
  const net = wire()
  const consent = vi.fn(async () => true)
  await open(net, 'owner', [person('a'), person('b')], { consent })
  const ask = (path: unknown, text = challenge) =>
    net.port('owner').authorize('a', { challenge: text, path } as never)
  for (const path of [
    ['owner', 'a'],
    ['a', 'b'],
    [],
    ['x', 'y', 'z', 'a'],
    ['x', 'x', 'a'],
    [1, 'a'],
    'a',
    undefined,
  ])
    expect(await ask(path)).toBeUndefined()
  expect(await ask(['a'], 'not a consent')).toBeUndefined()
  expect(consent).not.toHaveBeenCalled()
  expect(await ask(['x', 'y', 'a'])).toBe(sign('owner')(challenge))
  // Two guardians that point at each other end without a signature.
  await open(net, 'a', [person('b'), person('me')], { guardian: 'b' })
  await open(net, 'b', [person('a')], { guardian: 'a' })
  expect(await net.port('a').authorize('me', { challenge, path: ['me'] })).toBeUndefined()
})

test('an expired consent is not shown', async () => {
  const net = wire()
  const consent = vi.fn(async () => true)
  await open(net, 'owner', [person('a')], { consent, now: () => 9e15 })
  expect(await net.port('owner').authorize('a', { challenge, path: ['a'] })).toBeUndefined()
  expect(consent).not.toHaveBeenCalled()
})

test('canceling a task stops waiting for the owner of a Body', async () => {
  const net = wire()
  let waiting: AbortSignal | undefined
  const slow: Channel = {
    ...net.channel('me'),
    authorize: (_, __, signal) => {
      waiting = signal
      return new Promise(() => {})
    },
  }
  const { body, calls } = studio()
  const answers: boolean[] = []
  await open(net, 'me', [person('bob'), person('carol')], {
    channels: [slow],
    body: (_, session) => ({
      grant: createBodyAuthority(
        body,
        { tenant: 't', workspace: 'w', principal: 'carol', session: 'o' },
        Date.now,
        { verify: () => true },
      ).issue({
        relationship: 'borrowed',
        principal: 'p',
        session,
        capabilities: ['fs.write'],
        expiresAt: Date.now() + 60000,
      }),
      owner: () => 'carol',
    }),
    respond: async (_, access) => {
      answers.push(await access.review!(writing().action, never))
      // The turn is already canceled here, so a second request must not wait at all.
      answers.push(await access.review!(writing().action, never))
      return { status: 'cancelled', usage: 0 }
    },
  })
  const bob = net.client('bob', 'me')
  const { task } = await bob.send({ ...say('x'), configuration: { returnImmediately: true } })
  await settle()
  expect(waiting!.aborted).toBe(false)
  expect((await bob.cancel(task!.id)).status.state).toBe('TASK_STATE_CANCELED')
  await settle()
  expect(waiting!.aborted).toBe(true)
  expect(answers).toEqual([false, false])
  expect(calls).toEqual([])
})

test('a write with an unknown result stays open until the host settles it', async () => {
  const net = wire()
  const db = new DatabaseSync(':memory:')
  const { body } = studio()
  const loan: SocialOptions['body'] = (_, session) => ({
    grant: createBodyAuthority(body, {
      tenant: 't',
      workspace: 'w',
      principal: 'p',
      session: 'o',
    }).issue({
      relationship: 'private',
      principal: 'p',
      session,
      capabilities: ['fs.write'],
    }),
  })
  const { social } = await open(net, 'me', [person('bob')], {
    db,
    body: loan,
    respond: async () => ({ status: 'needs_reconciliation', output: '', usage: 1 }),
  })
  const bob = net.client('bob', 'me')
  const start = async () =>
    (await bob.send({ ...say('x'), configuration: { returnImmediately: true } })).task!.id
  const [good, bad] = [await start(), await start()]
  await settle()
  expect((await bob.get(good)).status.state).toBe('TASK_STATE_WORKING')
  expect(social.uncertain().map(({ task }) => task.id)).toEqual([good, bad])
  await social.settle('bob', good, true, 'It was saved.')
  await social.settle('bob', bad, false, 'It was not saved.')
  expect(output(await bob.get(good))).toEqual(['It was saved.'])
  expect((await bob.get(bad)).status).toMatchObject({
    state: 'TASK_STATE_FAILED',
    message: { parts: [{ text: 'It was not saved.' }] },
  })
  expect(social.uncertain()).toEqual([])
})

test('a running turn is not listed as uncertain', async () => {
  const net = wire()
  const { body } = studio()
  const db = new DatabaseSync(':memory:')
  let finish = () => {}
  const { social } = await open(net, 'me', [person('bob')], {
    db,
    respond: () => new Promise((resolve) => (finish = () => resolve(done()))),
    body: (_, session) => ({
      grant: createBodyAuthority(body, {
        tenant: 't',
        workspace: 'w',
        principal: 'p',
        session: 'o',
      }).issue({
        relationship: 'private',
        principal: 'p',
        session,
        capabilities: ['fs.write'],
      }),
    }),
  })
  const sending = net.client('bob', 'me').send(say('x'))
  await settle()
  expect(social.uncertain()).toEqual([])
  // After a crash at this point the write may or may not have happened.
  expect(durableTasks(db, 'me', Date.now).uncertain()).toHaveLength(1)
  finish()
  await sending
})

test('contacts are listed with their encryption, and plain channels need acceptance', async () => {
  const net = wire(false)
  const { turns } = await open(net, 'shop', [person('me', { plaintext: true })])
  const people = [person('shop', { owner: undefined })]
  const { social } = await open(net, 'me', people)
  expect(await tool(social, 'contact.list')({})).toEqual([
    { id: 'shop', name: 'SHOP', kind: 'agent', endToEnd: false, available: false },
  ])
  const send = tool(social, 'contact.send')
  expect(await send({ to: 'shop', text: 'hi' })).toMatchObject({
    ok: false,
    error: { code: 'UNAVAILABLE', to: 'shop', hint: expect.any(String) },
  })
  expect(turns).toEqual([])
  people[0] = person('shop', { plaintext: true })
  expect(await send({ to: 'shop', text: 'hi' })).toEqual({
    from: 'SHOP',
    endToEnd: false,
    status: 'completed',
    task: expect.any(String),
    text: 're: hi',
  })
  people[0] = person('shop', { channel: 'gone' })
  expect((await tool(social, 'contact.list')({}))[0].available).toBe(false)
  expect(await send({ to: 'shop', text: 'hi' })).toMatchObject({
    ok: false,
    error: { code: 'UNAVAILABLE', to: 'shop' },
  })
  expect(await send({ to: 'nobody', text: 'hi' })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND', to: 'nobody', hint: expect.any(String) },
  })
  await expect(send({ to: 'shop', text: ' ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
})

test('messages in one session share a context and separate sessions do not', async () => {
  const net = wire()
  const { turns } = await open(net, 'bob', [person('me')])
  const { social } = await open(net, 'me', [person('bob')])
  const send = tool(social, 'contact.send')
  await send({ to: 'bob', text: '1' }, { session: 'x' })
  await send({ to: 'bob', text: '2' }, { session: 'x' })
  await send({ to: 'bob', text: '3' }, { session: 'y' })
  expect(turns[0]!.session).toBe(turns[1]!.session)
  expect(turns[0]!.session).not.toBe(turns[2]!.session)
})

// A scripted remote agent. Each entry is the list of results for one request.
function remote(...replies: (object[] | 'hang')[]) {
  const requests: {
    method: string
    params: { message?: { taskId?: string; metadata?: Record<string, unknown> } }
  }[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body, signal) {
      const { id, ...request } = JSON.parse(body)
      requests.push(request)
      const reply = replies.shift()!
      if (reply !== 'hang')
        for (const result of reply) yield JSON.stringify({ jsonrpc: '2.0', id, result })
      if (reply === 'hang' || replies[0] === 'hang')
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
    },
  }
  return { channel, requests }
}
const status = (state: string, parts?: object[]) => ({
  statusUpdate: {
    taskId: 't',
    contextId: 'c',
    status: { state, ...(parts && { message: { messageId: 'q', role: 'ROLE_AGENT', parts } }) },
  },
})
const working = { task: { id: 't', status: { state: 'TASK_STATE_WORKING' } } }

test('replies are assembled from chunks, questions and direct messages', async () => {
  const chunk = (text: string, append?: boolean, artifactId = 'a') => ({
    artifactUpdate: {
      taskId: 't',
      contextId: 'c',
      append,
      artifact: { artifactId, parts: [{ text }] },
    },
  })
  const { channel, requests } = remote(
    [
      working,
      chunk('old'),
      chunk('Hel'),
      chunk('lo', true),
      chunk('!', true, 'b'),
      status('TASK_STATE_COMPLETED'),
    ],
    [working, status('TASK_STATE_INPUT_REQUIRED', [{ text: 'Which one?' }, { data: {} }])],
    [{ message: { messageId: 'd', role: 'ROLE_AGENT', parts: [{ text: 'direct' }] } }],
  )
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  const send = tool(social, 'contact.send')
  const base = { from: 'BOB', endToEnd: true }
  expect(await send({ to: 'bob', text: '1' })).toEqual({
    ...base,
    status: 'completed',
    task: 't',
    text: 'Hello\n!',
  })
  expect(await send({ to: 'bob', text: '2' })).toEqual({
    ...base,
    status: 'input_required',
    task: 't',
    text: 'Which one?',
  })
  // The answer continues the open task.
  expect(await send({ to: 'bob', text: '3' })).toEqual({
    ...base,
    status: 'completed',
    text: 'direct',
  })
  expect(requests.map((r) => r.params.message!.taskId)).toEqual([undefined, undefined, 't'])
})

test('a slow contact is reported as working and can be checked later', async () => {
  const finished = {
    id: 't',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [{ artifactId: 'a', parts: [{ text: 'late' }] }],
  }
  const { channel, requests } = remote([working], 'hang', [finished])
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    replyWaitMs: 5,
  })
  const send = tool(social, 'contact.send')
  expect(await send({ to: 'bob', text: '1' })).toMatchObject({ status: 'working', task: 't' })
  expect(await send({ to: 'bob', text: '2' })).toEqual({
    from: 'BOB',
    endToEnd: true,
    status: 'unknown',
    delivery: 'unconfirmed',
    text: '',
  })
  expect(await tool(social, 'contact.check')({ to: 'bob', task: 't' })).toEqual({
    from: 'BOB',
    endToEnd: true,
    status: 'completed',
    task: 't',
    text: 'late',
  })
  expect(requests.map((r) => r.method)).toEqual([
    'SendStreamingMessage',
    'SendStreamingMessage',
    'GetTask',
  ])
})

test('a canceled turn stops waiting for its contact', async () => {
  const { channel } = remote('hang')
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  const control = new AbortController()
  const pending = tool(social, 'contact.send')({ to: 'bob', text: '1' }, { signal: control.signal })
  await settle()
  control.abort(Error('GONE'))
  await expect(pending).rejects.toThrow('GONE')
})

test('a person receives a message without an immediate reply', async () => {
  const { channel } = remote([{ task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' } } }])
  const { social } = await open(wire(), 'me', [person('ann', { kind: 'human' })], {
    channels: [channel],
  })
  expect(await tool(social, 'contact.send')({ to: 'ann', text: 'hi' })).toMatchObject({
    from: 'ANN',
    status: 'delivered',
    text: '',
  })
})

test('closing stops every channel, cancels turns and refuses new work', async () => {
  const net = wire()
  const db = new DatabaseSync(':memory:')
  let aborted = false
  const { social } = await open(net, 'me', [person('bob')], {
    db,
    respond: async (_, __, signal) => {
      await new Promise((resolve) => {
        if (signal.aborted) resolve(undefined)
        else signal.addEventListener('abort', resolve, { once: true })
      })
      aborted = true
      return { status: 'cancelled', usage: 0 }
    },
  })
  const sent = await net.raw('bob', 'me').send(say('x'))
  await settle()
  await social.close()
  await social.close()
  expect(aborted).toBe(true)
  expect(net.stopped).toEqual(['me'])
  expect(
    (await awaitTask(db, 'me', 'bob', sent.task!.id, 'TASK_STATE_FAILED')).status.state,
  ).toBe('TASK_STATE_FAILED')
  await expect(net.client('bob', 'me').send(say('y'))).rejects.toThrow('CLOSED')
  expect(await net.port('me').authorize('bob', { challenge, path: ['bob'] })).toBeUndefined()
})

test('a channel that cannot start stops the channels before it', async () => {
  const net = wire()
  const broken: Channel = {
    ...net.channel('me', 'broken'),
    start() {
      throw Error('OFFLINE')
    },
  }
  await expect(open(net, 'me', [], { channels: [net.channel('me'), broken] })).rejects.toThrow(
    'OFFLINE',
  )
  expect(net.stopped).toEqual(['me'])
  const twice = [net.channel('me'), net.channel('me')]
  await expect(open(net, 'me', [], { channels: twice })).rejects.toThrow('DUPLICATE_CHANNEL')
})

test('a plain channel is refused in both directions until the user accepts it', async () => {
  const net = wire(false)
  const consent = vi.fn(async () => true)
  const people = [person('shop')]
  const { turns } = await open(net, 'me', people, { consent })
  await expect(net.client('shop', 'me').send(say('hi'))).rejects.toThrow('UNKNOWN_CONTACT')
  expect(await net.port('me').authorize('shop', { challenge, path: ['shop'] })).toBeUndefined()
  expect(turns).toEqual([])
  people[0] = person('shop', { plaintext: true })
  await net.client('shop', 'me').send(say('hi'))
  expect(turns).toHaveLength(1)
})

test('a contact removed while waiting gets no turn', async () => {
  const net = wire()
  const db = new DatabaseSync(':memory:')
  const people = [person('bob'), person('eve')]
  let finish = () => {}
  const { turns } = await open(net, 'me', people, {
    db,
    respond: async (turn) => {
      turns.push(turn)
      await new Promise<void>((resolve) => (finish = resolve))
      return done()
    },
  })
  const first = net.raw('bob', 'me').send(say('1'))
  const second = net.raw('eve', 'me').send(say('2'))
  await settle()
  people.pop()
  finish()
  await first
  await awaitTask(db, 'me', 'eve', (await second).task!.id, 'TASK_STATE_REJECTED')
  expect(turns.map((turn) => turn.user)).toEqual(['1'])
})

test('a message must be readable text of a bounded size', async () => {
  const net = wire()
  const { turns } = await open(net, 'me', [person('bob')])
  const bob = net.client('bob', 'me')
  for (const text of [' ', 'x'.repeat(4097)]) {
    const { task } = await bob.send(say(text))
    expect(task!.status).toMatchObject({
      state: 'TASK_STATE_REJECTED',
      message: { parts: [{ text: 'Send 1 to 4096 characters of text.' }] },
    })
  }
  expect(turns).toEqual([])
  const parts = [{ text: 'a' }, { text: 'b' }]
  await bob.send({ message: { messageId: 'two', role: 'ROLE_USER', parts } })
  expect(turns[0]!.user).toBe('a\nb')
})

test('a long reply is cut and marked for the model', async () => {
  const net = wire()
  await open(net, 'bob', [person('me')], { respond: async () => done('x'.repeat(8193)) })
  const { social } = await open(net, 'me', [person('bob')])
  const reply = await tool(social, 'contact.send')({ to: 'bob', text: 'hi' })
  expect(reply.text).toBe('x'.repeat(8192))
  expect(reply.truncated).toBe(true)
})

test('one contact can hold only a few consent requests open', async () => {
  const net = wire()
  let answer = () => {}
  const waiting = new Promise<boolean>((resolve) => (answer = () => resolve(true)))
  const consent = vi.fn(() => waiting)
  await open(net, 'owner', [person('a'), person('b')], { consent })
  const ask = (id: string) => net.port('owner').authorize(id, { challenge, path: [id] })
  const all = [ask('a'), ask('a'), ask('a'), ask('a'), ask('a'), ask('b')]
  expect(await all[4]).toBeUndefined()
  answer()
  const signed = sign('owner')(challenge)
  expect(await Promise.all(all)).toEqual([signed, signed, signed, signed, undefined, signed])
  expect(consent).toHaveBeenCalledTimes(5)
  expect(await ask('a')).toBe(signed)
})

test('an answer that arrives after the consent expired is not signed', async () => {
  const net = wire()
  let now = 1
  const consent = async () => {
    now = 9e15
    return true
  }
  await open(net, 'owner', [person('a')], { consent, now: () => now })
  expect(await net.port('owner').authorize('a', { challenge, path: ['a'] })).toBeUndefined()
})

test('checking a task that asks a question lets the next message answer it', async () => {
  const asking = {
    id: 't',
    status: {
      state: 'TASK_STATE_INPUT_REQUIRED',
      message: { messageId: 'q', role: 'ROLE_AGENT', parts: [{ text: 'Which one?' }] },
    },
  }
  const { channel, requests } = remote([asking], [working, status('TASK_STATE_COMPLETED')])
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  expect(await tool(social, 'contact.check')({ to: 'bob', task: 't' })).toMatchObject({
    status: 'input_required',
    text: 'Which one?',
  })
  await tool(social, 'contact.send')({ to: 'bob', text: 'this one' })
  expect(requests[1]!.params.message!.taskId).toBe('t')
})

test('settlement does not disclose a result to a delegate', async () => {
  const net = wire()
  const { social } = await open(net, 'me', [person('bob', { access: 'delegate' })], {
    respond: async () => ({ status: 'needs_reconciliation', output: '', usage: 1 }),
  })
  const bob = net.client('bob', 'me')
  const id = (await bob.send({ ...say('x'), configuration: { returnImmediately: true } })).task!.id
  await settle()
  await social.settle('bob', id, true, 'secret')
  expect(output(await bob.get(id))).toEqual(['Results are private.'])
})

test('a transport can resolve a destination outside the contact list without admitting it inbound', async () => {
  const net = wire()
  const receiver = await open(net, 'bob', [person('alice')])
  const sender = await open(net, 'alice', [], {
    outbound: (address) => (address === 'wire:bob' ? person('bob') : undefined),
  })
  try {
    expect(sender.social.recipient('wire:bob')).toEqual({ name: 'BOB', endToEnd: true })
    expect(await tool(sender.social, 'contact.list')({})).toEqual([])
    expect(await tool(sender.social, 'contact.send')({ to: 'wire:bob', text: 'hi' })).toMatchObject(
      {
        from: 'BOB',
        status: 'completed',
        text: 're: hi',
      },
    )
    expect(receiver.turns).toHaveLength(1)
    await expect(net.port('alice').receive('bob', '{}')).rejects.toThrow('UNKNOWN_CONTACT')
    expect(
      await tool(sender.social, 'contact.send')({ to: 'unknown', text: 'hi' }),
    ).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', to: 'unknown' } })
  } finally {
    await sender.social.close()
    await receiver.social.close()
  }
})

test('a silent recipient leaves delivery unconfirmed instead of claiming a successful send', async () => {
  const net = wire()
  const { social } = await open(net, 'alice', [person('bob')], {
    channels: [
      {
        ...net.channel('alice'),
        async *call() {
          yield* []
        },
      },
    ],
  })
  try {
    expect(await tool(social, 'contact.send')({ to: 'bob', text: 'hello' })).toMatchObject({
      status: 'unknown',
      delivery: 'unconfirmed',
    })
  } finally {
    await social.close()
  }
})

test('the direct-send policy only applies to an encrypted agent recipient', async () => {
  const local = wire()
  const remote = wire(false)
  const people = [
    person('report'),
    person('peer'),
    person('human', { kind: 'human' }),
    person('external', { channel: 'web', plaintext: true }),
  ]
  const { social } = await open(local, 'alice', people, {
    channels: [local.channel('alice'), remote.channel('alice', 'web')],
    directSend: (id) => id !== 'peer',
  })
  try {
    expect(social.canSendDirectly?.('report')).toBe(true)
    for (const id of ['peer', 'human', 'external', 'unknown'])
      expect(social.canSendDirectly?.(id)).toBe(false)
  } finally {
    await social.close()
  }
})

test('contact attachments and image parts reach the Being turn', async () => {
  const net = wire()
  const { turns } = await open(net, 'me', [person('bob')])
  const bob = net.client('bob', 'me')
  const image = {
    type: 'x-image' as const,
    id: 'i',
    key: 'k',
    iv: 'v',
    mime: 'image/webp' as const,
    width: 640,
    height: 480,
  }
  const attachments = [{ mime: 'image/webp' as const, data: 'aGVsbG8=' }]
  const sent = await bob.send({
    message: {
      messageId: 'img',
      role: 'ROLE_USER',
      parts: [{ text: '[图片]' }, image],
      attachments,
    },
  })
  expect(sent.task!.status.state).toBe('TASK_STATE_COMPLETED')
  expect(turns[0]).toMatchObject({ user: '[图片]', attachments })
  const empty = await bob.send({
    message: { messageId: 'empty', role: 'ROLE_USER', parts: [{ text: '' }], attachments },
  })
  expect(empty.task!.status.state).toBe('TASK_STATE_COMPLETED')
  expect(turns[1]!.user).toBe('[图片]')
  const blank = await bob.send({
    message: { messageId: 'blank', role: 'ROLE_USER', parts: [{ text: '' }] },
  })
  expect(blank.task!.status.state).toBe('TASK_STATE_REJECTED')
})


test('A2A contexts register sessions in the Being index with separate history per context', async () => {
  const db = new DatabaseSync(':memory:')
  const scope = { tenant: 'local', owner: 'self', id: 'bob' }
  const space = JSON.stringify(['local', 'self', 'bob'])
  const being = openBeing(db, {
    scope,
    identity: { name: 'Bob', gender: '', persona: 'reader' },
    now: () => 42,
    allowance: { interactive: null },
  })
  const net = wire()
  const model = script('first reply', 'second reply', 'third reply')
  const social = await openSocial({
    self: 'bob',
    contacts: () => [person('alice')],
    channels: [net.channel('bob')],
    tasks: durableTasks(db, space, Date.now),
    now: Date.now,
    session: (contact, principal, contextId, title) => {
      const session = being.sessions.a2a(principal, contextId, contact.access)
      being.sessions.ensure(session, conversationMeta('Bob', contact))
      if (title) being.sessions.rename(session, title)
      return session
    },
    respond: (turn, access, signal) => being.send(turn, model.provider, signal, access),
    sign: sign('bob'),
    verify,
  })
  try {
    const alice = net.client('alice', 'bob')
    const send = (
      messageId: string,
      contextId: string,
      text: string,
      metadata?: Record<string, unknown>,
    ) =>
      alice.send({
        message: {
          messageId,
          role: 'ROLE_USER',
          contextId,
          parts: [{ text }],
          ...(metadata ? { metadata } : {}),
        },
      })
    expect(
      (await send('m1', 'ctx-a', 'hello a', { sessionTitle: 'Project A' })).task!.status.state,
    ).toBe('TASK_STATE_COMPLETED')
    expect((await send('m2', 'ctx-a', 'again a')).task!.status.state).toBe('TASK_STATE_COMPLETED')
    expect(
      (await send('m3', 'ctx-b', 'hello b', { sessionTitle: 'Project B' })).task!.status.state,
    ).toBe('TASK_STATE_COMPLETED')
    model.verify()
    const sessionA = being.sessions.a2a('alice', 'ctx-a')
    const sessionB = being.sessions.a2a('alice', 'ctx-b')
    expect(sessionA).not.toBe(sessionB)
    expect(being.sessions.list().map((item) => item.id).sort()).toEqual(
      [sessionA, sessionB].sort(),
    )
    expect(being.sessions.list().map((item) => [item.kind, item.title]).sort()).toEqual([
      ['a2a', 'Project A'],
      ['a2a', 'Project B'],
    ])
    expect(being.sessions.rename(sessionA, 'Renamed A').title).toBe('Renamed A')
    expect(being.sessions.list().find((item) => item.id === sessionA)!.title).toBe('Renamed A')
    expect(being.sessions.read(sessionA).map((message) => message.text)).toEqual([
      'hello a',
      'first reply',
      'again a',
      'second reply',
    ])
    expect(being.sessions.read(sessionB).map((message) => message.text)).toEqual([
      'hello b',
      'third reply',
    ])
    expect(model.inputs[1]!.previous!.length).toBeGreaterThan(0)
    expect(model.inputs[2]!.previous!.length).toBe(0)
    const injected = being.sessions.interject(sessionA, 'owner note')
    expect(being.sessions.read(sessionA)).toContainEqual(injected)
    expect(being.sessions.list().find((item) => item.id === sessionA)!.participants).toEqual([
      { kind: 'agent', id: 'Bob', name: 'Bob', principalId: 'owner' },
      { kind: 'agent', id: 'alice', name: 'ALICE', principalId: 'alice' },
    ])
  } finally {
    await social.close()
    db.close()
  }
})


test('contact.send carries the local session title in A2A metadata', async () => {
  const completed = [
    {
      task: {
        id: 't',
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'ok' }] }],
      },
    },
  ]
  const done = Array.from({ length: 6 }, () => completed)
  const { channel, requests } = remote(...done)
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    title: (session) => (session === 's' ? 'Trip' : undefined),
    sessionTitle: () => 'Reused title',
  })
  const definition = social.tools.tools.find((item) => item.name === 'contact.send')!
  expect(definition.fields).toEqual(['to', 'text', 'title', 'purpose', 'thread_id', 'projection_id'])
  expect(definition.description).toContain('title')
  expect(definition.description).toContain('purpose')
  expect(definition.description).toContain('never the message text')
  const send = tool(social, 'contact.send')
  await send({ to: 'bob', text: 'hi', title: '' }, { session: 's' })
  await send({ to: 'bob', text: 'plan the trip', title: '' }, { session: 'other' })
  await send({ to: 'bob', text: 'hi', title: 'Explicit title' }, { session: 's' })
  expect(await send({ to: 'bob', text: 'hi', title: ' ' }, { session: 's' })).toMatchObject({
    ok: false,
    error: { code: 'TITLE_REQUIRED', field: 'title' },
  })
  expect(requests[0]!.params.message!.metadata).toMatchObject({
    sessionTitle: 'Reused title',
    purpose: 'Achieve the thread goal and report the result back',
  })
  expect(requests[1]!.params.message!.metadata).toMatchObject({
    sessionTitle: 'Reused title',
    purpose: 'Achieve the thread goal and report the result back',
  })
  expect(requests[2]!.params.message!.metadata).toMatchObject({
    sessionTitle: 'Explicit title',
    purpose: 'Achieve the thread goal and report the result back',
  })
})

test('an accept failure rejects the inbound task before any turn runs', async () => {
  const db = new DatabaseSync(':memory:')
  const net = wire()
  const { social, turns } = await open(net, 'me', [person('bob')], {
    db,
    accept: () => {
      throw Error('refused')
    },
  })
  const sent = await net.raw('bob', 'me').send(say('hello'))
  expect(
    (await awaitTask(db, 'me', 'bob', sent.task!.id, 'TASK_STATE_REJECTED')).status.state,
  ).toBe('TASK_STATE_REJECTED')
  expect(turns).toEqual([])
  await social.close()
})


test('contact.send refuses a new A2A conversation without a title', async () => {
  const completed = [
    {
      task: {
        id: 't',
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'ok' }] }],
      },
    },
  ]
  const { channel, requests } = remote(completed)
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  const send = tool(social, 'contact.send')
  expect(await send({ to: 'bob', text: 'first sentence', title: '' })).toMatchObject({
    ok: false,
    error: { code: 'TITLE_REQUIRED', field: 'title' },
  })
  expect(requests).toEqual([])
})


test('A2A failed and rejected tasks carry explicit error codes without leaking secrets', async () => {
  const db = new DatabaseSync(':memory:')
  const net = wire()
  let outcome: Outcome = { status: 'failed', output: 'STOP', usage: 1 }
  await open(net, 'me', [person('bob')], { db, respond: async () => outcome })
  const bob = net.client('bob', 'me')
  const failed = await bob.send(say('fail'))
  const done = await awaitTask(db, 'me', 'bob', failed.task!.id, 'TASK_STATE_FAILED')
  expect(done.status.message?.parts?.[0]).toMatchObject({ text: 'FAILED: STOP' })
  outcome = { status: 'deferred', reason: 'budget' }
  const rejected = await bob.send(say('defer'))
  const deferred = await awaitTask(db, 'me', 'bob', rejected.task!.id, 'TASK_STATE_REJECTED')
  expect(deferred.status.message?.parts?.[0]).toMatchObject({ text: 'REJECTED: BEING_BUDGET' })
})


test('A2A rejects a contact that disappears before execution with explicit code', async () => {
  const db = new DatabaseSync(':memory:')
  const net = wire()
  let calls = 0
  const list = [person('bob')]
  await open(net, 'me', list, { db, contacts: () => (calls++ === 0 ? list : []) })
  const sent = await net.client('bob', 'me').send(say('gone'))
  const task = await awaitTask(db, 'me', 'bob', sent.task!.id, 'TASK_STATE_REJECTED')
  expect(task.status.message?.parts?.[0]).toMatchObject({ text: 'REJECTED: UNKNOWN_CONTACT' })
})

test('same-owner local Being peers may borrow a Body even with chat access', async () => {
  const net = wire()
  const { body, calls } = studio()
  const being = openBeing(new DatabaseSync(':memory:'), {
    scope: { tenant: 'local', owner: 'self', id: 'me' },
    now: () => 1,
    allowance: { interactive: 4096 },
    steps: 3,
  })
  const model = script(writing, 'saved', 'no tools')
  const local = person('bob', { access: 'chat', local: true, channel: 'wire' })
  const remote = person('eve', { access: 'chat', channel: 'wire' })
  const seen: string[] = []
  await open(net, 'me', [local, remote], {
    respond: (turn, access, signal) => being.send(turn, model.provider, signal, access),
    body: (contact, session) => {
      seen.push(contact.id)
      if (contact.id !== 'bob') return
      const grant = createBodyAuthority(body, {
        tenant: 'local', workspace: 'w', principal: being.principal, session: 'own',
      }).issue({
        relationship: 'private',
        principal: being.principal,
        session,
        capabilities: ['fs.write'],
      })
      return { grant }
    },
  })
  expect(output((await net.client('bob', 'me').send(say('write'))).task)).toEqual(['saved'])
  await net.client('eve', 'me').send(say('write'))
  expect(calls).toEqual(['a.txt'])
  expect(seen).toEqual(['bob'])
  model.verify()
})

test('local markers on non-agent or web contacts do not borrow a Body', async () => {
  const net = wire()
  const loan = vi.fn()
  const turns: string[] = []
  await open(net, 'me', [
    person('human', { kind: 'human', access: 'chat', local: true, channel: 'web' }),
    person('web', { channel: 'web', plaintext: true, access: 'chat', local: true }),
  ], {
    channels: [net.channel('me', 'web')],
    body: loan,
    respond: async (turn) => {
      turns.push(turn.user)
      return done('ok')
    },
  })
  await net.client('human', 'me').send(say('hi human'))
  await net.client('web', 'me').send(say('hi web'))
  expect(loan).not.toHaveBeenCalled()
  expect(turns).toEqual(['hi human', 'hi web'])
})

test('contact.send splits long messages into bounded A2A chunks with metadata', async () => {
  const requests: any[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      const task = {
        id: 't' + requests.length,
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'ok' + requests.length }] }],
      }
      yield JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { task } })
    },
  }
  const sent = vi.fn()
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    sent,
  })
  const long = '中'.repeat(5000)
  const reply = await tool(social, 'contact.send')({ to: 'bob', text: long })
  expect(requests).toHaveLength(2)
  expect(requests[0]!.params.message.parts[0].text).toBe('中'.repeat(4096))
  expect(requests[1]!.params.message.parts[0].text).toBe('中'.repeat(904))
  expect(requests[0]!.params.message.messageId).not.toBe(requests[1]!.params.message.messageId)
  expect(requests[0]!.params.message.metadata).toEqual({
    sessionTitle: 'Topic',
    purpose: 'Achieve the thread goal and report the result back',
    chunk: { id: expect.any(String), index: 0, total: 2 },
  })
  expect(requests[1]!.params.message.metadata).toEqual({
    sessionTitle: 'Topic',
    purpose: 'Achieve the thread goal and report the result back',
    chunk: { id: requests[0]!.params.message.metadata.chunk.id, index: 1, total: 2 },
  })
  expect(requests[1]!.params.message.contextId).toBe(requests[0]!.params.message.contextId)
  expect(reply).toMatchObject({ status: 'completed', tasks: ['t1', 't2'], text: 'ok1\nok2' })
  expect(sent).toHaveBeenCalledOnce()
  expect(sent.mock.calls[0]![3]).toBe(long)
})

test('contact.send stops after a failed long-message chunk and rejects oversized input', async () => {
  const requests: any[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      const task = {
        id: 't1',
        status: {
          state: 'TASK_STATE_FAILED',
          message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'FAILED: X' }] },
        },
      }
      yield JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { task } })
    },
  }
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  const reply = await tool(social, 'contact.send')({ to: 'bob', text: 'x'.repeat(5000) })
  expect(requests).toHaveLength(1)
  expect(reply).toMatchObject({ status: 'failed', tasks: ['t1'], text: 'FAILED: X' })
  await expect(tool(social, 'contact.send')({ to: 'bob', text: 'x'.repeat(65537) })).rejects.toMatchObject({
    code: 'INVALID_ARGUMENTS',
  })
})

test('contact.send reports a working task when a detached stream ends after WORKING', async () => {
  const { channel, requests } = remote([working])
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  expect(await tool(social, 'contact.send')({ to: 'bob', text: 'hi' })).toMatchObject({
    status: 'working',
    task: 't',
  })
  expect(requests).toHaveLength(1)
})

test('contact.send recovers a lost task receipt with an idempotent SendMessage', async () => {
  const requests: any[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      if (request.method === 'SendStreamingMessage') return
      const task = {
        id: 't1',
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'recovered' }] }],
      }
      yield JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { task } })
    },
  }
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  const reply = await tool(social, 'contact.send')({ to: 'bob', text: 'hi' })
  expect(reply).toMatchObject({ status: 'completed', task: 't1', text: 'recovered' })
  expect(requests.map((request) => request.method)).toEqual(['SendStreamingMessage', 'SendMessage'])
  expect(requests[1]!.params.configuration).toEqual({ returnImmediately: true })
  expect(requests[1]!.params.message.messageId).toBe(requests[0]!.params.message.messageId)
})

test('contact.send recovery also accepts a direct agent message', async () => {
  const requests: any[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      if (request.method === 'SendStreamingMessage') return
      const message = { messageId: 'd', role: 'ROLE_AGENT', parts: [{ text: 'direct recovered' }] }
      yield JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { message } })
    },
  }
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  expect(await tool(social, 'contact.send')({ to: 'bob', text: 'hi' })).toMatchObject({
    status: 'completed',
    text: 'direct recovered',
  })
  expect(requests).toHaveLength(2)
})

test('contact.send long-message wait timeout stops remaining chunks', async () => {
  const { channel, requests } = remote('hang')
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    replyWaitMs: 5,
  })
  const reply = await tool(social, 'contact.send')({ to: 'bob', text: 'x'.repeat(5000) })
  expect(reply).toMatchObject({ status: 'unknown', delivery: 'unconfirmed' })
  expect(requests).toHaveLength(1)
})

test('contact.check returns structured receipt errors and failed OUTCOME_UNKNOWN states', async () => {
  const notFound: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      yield JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32001, message: 'Task not found' },
      })
    },
  }
  const first = await open(wire(), 'me', [person('bob')], { channels: [notFound] })
  expect(await tool(first.social, 'contact.check')({ to: 'bob', task: 't' })).toEqual({
    ok: false,
    error: {
      code: 'NOT_FOUND',
      to: 'bob',
      task: 't',
      message: 'No task was found for this contact.',
      hint: 'Use the task id returned by contact.send. If contact.send gave no task id, check contact.list and send again only if needed.',
    },
  })

  const invalid: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      yield 'not json'
      void request
    },
  }
  const second = await open(wire(), 'me', [person('bob')], { channels: [invalid] })
  expect(await tool(second.social, 'contact.check')({ to: 'bob', task: 't' })).toMatchObject({
    ok: false,
    error: { code: 'UNAVAILABLE', to: 'bob', task: 't', hint: expect.any(String) },
  })

  const hang = remote('hang').channel
  const third = await open(wire(), 'me', [person('bob')], { channels: [hang], replyWaitMs: 5 })
  expect(await tool(third.social, 'contact.check')({ to: 'bob', task: 't' })).toMatchObject({
    ok: false,
    error: { code: 'UNAVAILABLE', to: 'bob', task: 't' },
  })
  expect(await tool(third.social, 'contact.check')({ to: 'bob', task: '  ' })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENTS', field: 'task', to: 'bob' },
  })

  const failed = remote([
    {
      id: 't',
      status: {
        state: 'TASK_STATE_FAILED',
        message: {
          messageId: 'm',
          role: 'ROLE_AGENT',
          parts: [{ text: 'OUTCOME_UNKNOWN: 任务回执不可用；消息可能已送达' }],
        },
      },
    },
  ])
  const fourth = await open(wire(), 'me', [person('bob')], { channels: [failed.channel] })
  expect(await tool(fourth.social, 'contact.check')({ to: 'bob', task: 't' })).toEqual({
    from: 'BOB',
    endToEnd: true,
    status: 'failed',
    task: 't',
    text: 'OUTCOME_UNKNOWN: 任务回执不可用；消息可能已送达',
  })
})

test('contact.send resolves ids, addresses, unique names, aliases and reports detailed errors', async () => {
  const net = wire()
  const pubkey = 'a'.repeat(64)
  const human = 'b'.repeat(64)
  const peer = person(pubkey, {
    name: 'Frija 高手',
    access: 'chat',
    channel: 'wire',
    aliases: ['org-member-1'],
  })
  const humanPerson = person(human, { name: 'Owner', kind: 'human', channel: 'wire' })
  const { social } = await open(net, 'me', [peer, humanPerson])
  await open(net, pubkey, [person('me')])
  await open(net, human, [person('me')])
  const send = tool(social, 'contact.send')
  const check = tool(social, 'contact.check')
  const list = await tool(social, 'contact.list')({})
  expect(list).toEqual([
    {
      id: pubkey,
      address: 'being:' + pubkey,
      name: 'Frija 高手',
      kind: 'agent',
      endToEnd: true,
      available: true,
    },
    {
      id: human,
      address: 'human:' + human,
      name: 'Owner',
      kind: 'human',
      endToEnd: true,
      available: true,
    },
  ])
  for (const to of [
    pubkey,
    'being:' + pubkey,
    'Frija 高手',
    ' frija 高手 ',
    'Ｆｒｉｊａ　高手',
    'being:Frija 高手',
    'being:org-member-1',
    'org-member-1',
    'human:' + human,
    human,
  ]) {
    const reply = await send({ to, text: 'hello' })
    expect(reply, to).toMatchObject({ status: 'completed', text: 're: hello' })
  }
  expect(await check({ to: 'Frija 高手', task: 'missing-task' })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND', to: 'Frija 高手', task: 'missing-task' },
  })
  const unknown = await send({ to: 'Nobody', text: 'hello' })
  expect(unknown).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND', to: 'Nobody', hint: expect.any(String) },
  })
  expect(unknown.error.candidates).toEqual([
    { id: pubkey, address: 'being:' + pubkey, name: 'Frija 高手', kind: 'agent' },
    { id: human, address: 'human:' + human, name: 'Owner', kind: 'human' },
  ])
  const invalid = await send({ to: '   ', text: 'hello' })
  expect(invalid).toMatchObject({
    ok: false,
    error: { code: 'INVALID_TARGET', to: '   ', hint: expect.any(String) },
  })
  expect(await send({ to: undefined as any, text: 'hello' })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_TARGET', to: 'undefined', hint: expect.any(String) },
  })
})

test('contact.send reports ambiguous names with at most eight candidates', async () => {
  const net = wire()
  const people = Array.from({ length: 10 }, (_, index) =>
    person('p' + index, { name: index < 2 ? 'Alex' : 'Other' + index, channel: 'wire' }),
  )
  const { social } = await open(net, 'me', people)
  const reply = await tool(social, 'contact.send')({ to: 'Alex', text: 'hi' })
  expect(reply).toMatchObject({
    ok: false,
    error: { code: 'AMBIGUOUS', to: 'Alex', hint: expect.any(String) },
  })
  expect(reply.error.candidates).toHaveLength(2)
  expect(reply.error.candidates.map((c: any) => c.id)).toEqual(['p0', 'p1'])
  const many = Array.from({ length: 10 }, (_, index) =>
    person('q' + index, { name: 'Person ' + index, channel: 'wire', aliases: ['shared'] }),
  )
  const second = await open(wire(), 'me', many)
  const shared = await tool(second.social, 'contact.send')({ to: 'shared', text: 'hi' })
  expect(shared.error.code).toBe('AMBIGUOUS')
  expect(shared.error.candidates).toHaveLength(8)
})


test('contact.list and recipient resolve prefixed, URL and outbound targets', async () => {
  const net = wire()
  const { social } = await open(net, 'me', [
    person('being:legacy', { name: 'Legacy', channel: 'wire' }),
    person('https://agent.example/a', { name: 'Web', channel: 'web', plaintext: true }),
  ])
  expect(await tool(social, 'contact.list')({})).toEqual([
    { id: 'being:legacy', address: 'being:legacy', name: 'Legacy', kind: 'agent', endToEnd: true, available: true },
    { id: 'https://agent.example/a', address: 'https://agent.example/a', name: 'Web', kind: 'agent', endToEnd: false, available: false },
  ])
  const hex = 'c'.repeat(64)
  const addresses: string[] = []
  const { social: outbound } = await open(wire(), 'me', [person('other', { channel: 'wire' })], {
    outbound: (address) => {
      addresses.push(address)
      if (address === 'being:remote' || address === 'being:' + hex || address === 'human:' + hex || address === 'https://agent.example/b' || address === 'destination-1')
        return person('target', { name: 'Target', channel: 'wire' })
    },
  })
  expect(outbound.recipient('BEING:remote')).toEqual({ name: 'Target', endToEnd: true })
  expect(addresses).toEqual(['BEING:remote', 'being:remote'])
  addresses.length = 0
  expect(outbound.recipient(hex)).toEqual({ name: 'Target', endToEnd: true })
  expect(addresses).toEqual(['being:' + hex])
  addresses.length = 0
  const { social: humanOutbound } = await open(wire(), 'me', [person('other', { channel: 'wire' })], {
    outbound: (address) => {
      addresses.push(address)
      if (address === 'human:' + hex) return person('target', { name: 'Target', channel: 'wire' })
    },
  })
  expect(humanOutbound.recipient(hex)).toEqual({ name: 'Target', endToEnd: true })
  expect(addresses).toEqual(['being:' + hex, 'human:' + hex])
  expect(outbound.recipient('https://agent.example/b')).toEqual({ name: 'Target', endToEnd: true })
  expect(outbound.recipient('destination-1')).toEqual({ name: 'Target', endToEnd: true })
  const { social: bare } = await open(wire(), 'me', [person('other', { channel: 'wire' }), person('D'.repeat(64), { channel: 'wire' })])
  expect(bare.recipient(hex)).toBeUndefined()
  expect(bare.recipient('destination-1')).toBeUndefined()
  expect(bare.recipient('https://agent.example/b')).toBeUndefined()
  expect(bare.recipient('d'.repeat(64))).toEqual({ name: 'D'.repeat(64).toUpperCase(), endToEnd: true })
})

test('contact.check resolves unique names and reports target and blank task errors', async () => {
  const net = wire()
  const { social } = await open(net, 'me', [person('bob', { name: 'Bob', channel: 'wire' })])
  expect(await tool(social, 'contact.check')({ to: 'Nobody', task: 't' })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND', to: 'Nobody', hint: expect.any(String) },
  })
  expect(await tool(social, 'contact.check')({ to: 'Bob', task: '  ' })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENTS', to: 'Bob', field: 'task' },
  })
  expect(await tool(social, 'contact.check')({ to: 'Bob', task: undefined as any })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENTS', to: 'Bob', field: 'task' },
  })
  const hang = remote('hang').channel
  const { social: waiting } = await open(wire(), 'me', [person('bob', { name: 'Bob' })], {
    channels: [hang],
    replyWaitMs: 60000,
  })
  const controller = new AbortController()
  const pending = tool(waiting, 'contact.check')({ to: 'Bob', task: 'missing' }, { signal: controller.signal })
  await settle()
  controller.abort(Error('GONE'))
  await expect(pending).rejects.toThrow('GONE')
})

test('contact.send long messages mark combined replies truncated', async () => {
  const requests: any[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      const task = {
        id: 't' + requests.length,
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'y'.repeat(5000) }] }],
      }
      yield JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { task } })
    },
  }
  const { social } = await open(wire(), 'me', [person('bob')], { channels: [channel] })
  const reply = await tool(social, 'contact.send')({ to: 'bob', text: 'x'.repeat(5000) })
  expect(reply).toMatchObject({ status: 'completed', truncated: true })
  expect(reply.text).toHaveLength(8192)
})

test('contact.send requires title and purpose, reuses threads and manages thread purpose/close/list', async () => {
  const completed = [
    {
      task: {
        id: 't',
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'ok' }] }],
      },
    },
  ]
  const { channel, requests } = remote(...Array.from({ length: 8 }, () => completed))
  const threads = new Map<string, any>()
  let sequence = 0
  let context = { depth: 0, chain: [] as string[] }
  const sent = vi.fn()
  const threadReply = vi.fn()
  const threadFor = (session: string, peer: Person, threadId?: string) => {
    if (threadId) {
      const found = threads.get(threadId)
      return found && found.session === session && found.peer_id === peer.id ? found : undefined
    }
    return [...threads.values()]
      .filter((t) => t.session === session && t.peer_id === peer.id && t.status !== 'closed')
      .at(-1)
  }
  const threadCreate = (session: string, { peer, title, purpose }: any) => {
    const thread = {
      thread_id: 'thread:' + ++sequence,
      session,
      peer_id: peer.id,
      peer_name: peer.name,
      title,
      purpose,
      origin_session_id: session,
      origin_participants: [],
      origin_last_message: '',
      origin_actor: { kind: 'agent' as const, id: 'me', name: 'me', principalId: 'owner' },
      origin_being: 'me',
      report_to: session,
      parent_session_id: session,
      depth: context.depth + 1,
      chain: [...context.chain, 'me'],
      status: 'open',
      created_at: 1,
      updated_at: 1,
    }
    threads.set(thread.thread_id, thread)
    return thread as any
  }
  const threadUpdate = (session: string, threadId: string, patch: any) => {
    const thread = threads.get(threadId)
    if (!thread || thread.session !== session) throw Error('NOT_FOUND')
    Object.assign(thread, patch)
    return thread
  }
  const threadClose = (session: string, threadId: string) => {
    const thread = threads.get(threadId)
    if (!thread || thread.session !== session) throw Error('NOT_FOUND')
    thread.status = 'closed'
    return thread
  }
  const threadList = (session: string) => [...threads.values()].filter((t) => t.session === session)
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    threadFor,
    threadCreate,
    threadUpdate,
    threadClose,
    threadList,
    threadContext: () => context,
    sent,
    threadReply,
  })
  const send = tool(social, 'contact.send')
  expect(await send({ to: 'bob', text: 'hi', title: '', purpose: 'Report the result' })).toMatchObject({
    ok: false,
    error: { code: 'TITLE_REQUIRED', field: 'title' },
  })
  expect(await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: '' })).toMatchObject({
    ok: false,
    error: { code: 'PURPOSE_REQUIRED', field: 'purpose' },
  })
  expect(await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: '   ' })).toMatchObject({
    ok: false,
    error: { code: 'PURPOSE_REQUIRED', field: 'purpose' },
  })
  expect(await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'ok\0' })).toMatchObject({
    ok: false,
    error: { code: 'PURPOSE_REQUIRED', field: 'purpose' },
  })
  expect(await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'Trip' })).toMatchObject({
    ok: false,
    error: { code: 'PURPOSE_REQUIRED', field: 'purpose' },
  })
  expect(
    await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'x'.repeat(201) }),
  ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS', field: 'purpose' } })
  expect(
    await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'Valid purpose', thread_id: 'x'.repeat(129) }),
  ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS', field: 'thread_id' } })
  expect(
    await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'Valid purpose', projection_id: 'x'.repeat(129) }),
  ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS', field: 'projection_id' } })
  expect(await tool(social, 'contact.sessions')({ to: 'Nobody' })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  })
  expect(await tool(social, 'contact.sessions')({ to: 'bob' })).toEqual({ ok: true, sessions: [] })
  expect(
    await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'Valid purpose', thread_id: 'missing' }),
  ).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', field: 'thread_id' } })
  const first = await send({ to: 'bob', text: 'hi', title: 'Trip', purpose: 'Plan the trip and report back' })
  expect(first).toMatchObject({
    status: 'completed',
    thread_id: 'thread:1',
    purpose: 'Plan the trip and report back',
  })
  expect(requests[0]!.params.message!.metadata).toMatchObject({
    sessionTitle: 'Trip',
    purpose: 'Plan the trip and report back',
    thread_id: 'thread:1',
    parent_session_id: 's',
    origin_being: 'me',
    report_to: 's',
    depth: 1,
    chain: ['me'],
  })
  expect(sent).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'bob' }),
    expect.any(String),
    'Trip',
    'hi',
    expect.objectContaining({ thread: expect.objectContaining({ thread_id: 'thread:1' }), purpose: 'Plan the trip and report back' }),
  )
  expect(threadReply).toHaveBeenCalledWith(
    expect.objectContaining({ thread_id: 'thread:1' }),
    expect.objectContaining({ id: 'bob' }),
    'ok',
    { taskId: 't', late: false },
  )
  const reused = await send({ to: 'bob', text: 'again', title: '', purpose: '' })
  expect(reused).toMatchObject({ thread_id: 'thread:1', purpose: 'Plan the trip and report back' })
  expect(requests[1]!.params.message!.metadata).toMatchObject({ sessionTitle: 'Trip', thread_id: 'thread:1' })
  const same = await send({ to: 'bob', text: 'same', title: 'Trip', purpose: 'Plan the trip and report back' })
  expect(same).toMatchObject({ thread_id: 'thread:1' })
  const parallel = await send({ to: 'bob', text: 'parallel', title: 'Parallel', purpose: 'Parallel purpose', thread_id: 'new' })
  expect(parallel).toMatchObject({ thread_id: 'thread:2', purpose: 'Parallel purpose' })

  const setPurpose = tool(social, 'contact.setPurpose')
  expect(await setPurpose({ to: 'Nobody', purpose: 'Valid purpose' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(await setPurpose({ to: 'bob' })).toMatchObject({ ok: false, error: { code: 'PURPOSE_REQUIRED' } })
  expect(await setPurpose({ to: 'bob', purpose: '' })).toMatchObject({ ok: false, error: { code: 'PURPOSE_REQUIRED' } })
  expect(await setPurpose({ to: 'bob', purpose: 'Trip', thread_id: 'thread:1' })).toMatchObject({
    ok: false,
    error: { code: 'PURPOSE_REQUIRED' },
  })
  expect(await setPurpose({ to: 'bob', purpose: 'x'.repeat(201) })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENTS' },
  })
  expect(await setPurpose({ to: 'bob', purpose: 'Updated purpose', thread_id: 'missing' })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  })
  expect(await setPurpose({ to: 'bob', purpose: 'Updated purpose and report', thread_id: 'thread:1' })).toEqual({
    ok: true,
    thread_id: 'thread:1',
    purpose: 'Updated purpose and report',
  })
  expect(await tool(social, 'thread.list')({})).toMatchObject({
    threads: expect.arrayContaining([
      expect.objectContaining({ thread_id: 'thread:1', purpose: 'Updated purpose and report' }),
    ]),
  })
  threads.get('thread:1').task_id = 'task-1'
  threads.get('thread:1').last_message = 'last message'
  expect(await tool(social, 'thread.list')({})).toMatchObject({
    threads: expect.arrayContaining([
      expect.objectContaining({ thread_id: 'thread:1', task_id: 'task-1', last_message: 'last message' }),
    ]),
  })
  const close = tool(social, 'thread.close')
  expect(await close({})).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS' } })
  expect(await close({ thread_id: '' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENTS' } })
  expect(await close({ thread_id: 'missing' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(await close({ thread_id: 'thread:1' })).toEqual({ ok: true, thread_id: 'thread:1', status: 'closed' })

  context = { depth: 3, chain: [] }
  expect(await send({ to: 'bob', text: 'deep', title: 'Deep', purpose: 'Too deep to delegate', thread_id: 'new' })).toMatchObject({
    ok: false,
    error: { code: 'A2A_DEPTH_LIMIT' },
  })
  context = { depth: 0, chain: ['bob'] }
  expect(await send({ to: 'bob', text: 'loop', title: 'Loop', purpose: 'Cycle back to bob', thread_id: 'new' })).toMatchObject({
    ok: false,
    error: { code: 'A2A_CYCLE' },
  })
  context = { depth: 0, chain: [] }
  for (let index = 0; index < 16; index++)
    threads.set('full:' + index, { ...threads.get('thread:1'), thread_id: 'full:' + index, session: 'full' })
  // list returns all threads in session; fill current session to the limit
  for (let index = 0; index < 16; index++)
    threads.set('limit:' + index, { ...threads.get('thread:1'), thread_id: 'limit:' + index, session: 's', status: 'closed' })
  expect(await send({ to: 'bob', text: 'many', title: 'Many', purpose: 'One thread too many', thread_id: 'new' })).toMatchObject({
    ok: false,
    error: { code: 'THREAD_LIMIT' },
  })
})

test('contact.send watches a working thread task and delivers a late peer reply', async () => {
  const requests: any[] = []
  let gets = 0
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      if (request.method === 'SendStreamingMessage') {
        yield JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { task: { id: 't1', status: { state: 'TASK_STATE_WORKING' } } },
        })
        return
      }
      gets++
      const task = {
        id: 't1',
        status: { state: gets === 1 ? 'TASK_STATE_WORKING' : 'TASK_STATE_COMPLETED' },
        artifacts:
          gets === 1
            ? []
            : [{ artifactId: 'a', parts: [{ text: 'late answer' }, { data: { ignored: true } }] }],
      }
      yield JSON.stringify({ jsonrpc: '2.0', id: request.id, result: task })
    },
  }
  const threads = new Map<string, any>()
  const threadReply = vi.fn()
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    latePollMs: 5,
    threadFor: (session, peer) =>
      [...threads.values()].find((t) => t.session === session && t.peer_id === peer.id),
    threadCreate: (session, { peer, title, purpose }) => {
      const thread = {
        thread_id: 'thread:late', session, peer_id: peer.id, peer_name: peer.name, title, purpose,
        origin_session_id: session, origin_participants: [], origin_last_message: '',
        origin_actor: { kind: 'agent', id: 'me', name: 'me', principalId: 'owner' },
        origin_being: 'me', report_to: session, parent_session_id: session, depth: 1, chain: ['me'],
        status: 'open', created_at: 1, updated_at: 1,
      }
      threads.set(thread.thread_id, thread)
      return thread as any
    },
    threadUpdate: (_, id, patch) => Object.assign(threads.get(id), patch),
    threadReply,
  })
  const reply = await tool(social, 'contact.send')({
    to: 'bob', text: 'hi', title: 'Late', purpose: 'Get a late reply and report back',
  })
  expect(reply).toMatchObject({ status: 'working', task: 't1' })
  await vi.waitFor(() =>
    expect(threadReply).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: 'thread:late' }),
      expect.objectContaining({ id: 'bob' }),
      'late answer',
      { taskId: 't1', late: true },
    ),
  )
  await social.close()
})


test('social thread helpers work without optional callbacks and fall back to legacy title/purpose', async () => {
  const completed = [
    {
      task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ artifactId: 'a', parts: [{ text: 'ok' }] }] },
    },
  ]
  const { channel } = remote(...Array.from({ length: 4 }, () => completed))
  const minimalThread: any = {
    thread_id: 'thread:min', session: 's', peer_id: 'bob', peer_name: 'bob', title: 'Min', purpose: 'Min purpose',
    origin_session_id: 's', origin_participants: [], origin_last_message: '',
    origin_actor: { kind: 'agent', id: 'me', name: 'me', principalId: 'owner' },
    status: 'open', created_at: 1, updated_at: 1, depth: 1, chain: [],
  }
  let created = false
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    threadFor: (session, peer) => (session === 's' && peer.id === 'bob' ? minimalThread : undefined),
    threadCreate: () => {
      created = true
      return minimalThread
    },
  })
  const send = tool(social, 'contact.send')
  const first = await send({ to: 'bob', text: 'hi', title: 'T', purpose: 'P' })
  expect(first).toMatchObject({ status: 'completed', thread_id: 'thread:min' })
  expect(created).toBe(true)
  // threadUpdate is absent: update branch returns the raw thread, and thread.list/close have no callbacks.
  expect(await tool(social, 'contact.setPurpose')({ to: 'bob', purpose: 'Updated purpose' })).toEqual({
    ok: true,
    thread_id: 'thread:min',
    purpose: 'Updated purpose',
  })
  expect(await tool(social, 'thread.list')({})).toEqual({ threads: [] })
  expect(await tool(social, 'thread.close')({ thread_id: 'thread:min' })).toEqual({
    ok: true,
    thread_id: 'thread:min',
    status: 'closed',
  })
  await social.close()

  // threadContext without threadList skips the thread budget check.
  const noList = remote(completed)
  const { social: noListSocial } = await open(wire(), 'me', [person('bob')], {
    channels: [noList.channel],
    threadContext: () => ({ depth: 0, chain: [] }),
    threadCreate: () => minimalThread,
  })
  expect(
    await tool(noListSocial, 'contact.send')({ to: 'bob', text: 'hi', title: 'NoList', purpose: 'No list outcome' }),
  ).toMatchObject({ status: 'completed', thread_id: 'thread:min' })
  await noListSocial.close()

  const fallback = remote(completed)
  const { social: legacy } = await open(wire(), 'me', [person('bob')], {
    channels: [fallback.channel],
    sessionTitle: () => 'Legacy',
    sessionPurpose: () => 'x'.repeat(201),
  })
  expect(await tool(legacy, 'contact.send')({ to: 'bob', text: 'hi', title: '', purpose: '' })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENTS', field: 'purpose' },
  })
  await legacy.close()
})

test('local peers may forward A2A to local peers without host review, but not to remote or missing targets', async () => {
  const net = wire()
  const review = vi.fn(async () => false)
  const answers: unknown[] = []
  const local = person('local', { local: true })
  const target = person('target', { local: true })
  const remotePerson = person('remote')
  const respond: SocialOptions['respond'] = async (_, access) => {
    const action = (to?: string) =>
      ({ name: 'contact.send', args: to === undefined ? {} : { to, text: 'x' } }) as any
    for (const item of [action('target'), action('remote'), action('missing'), action()])
      answers.push(await access.review!(item, never))
    answers.push(await access.review!({ name: 'plugin.run', args: {} }, never))
    return done()
  }
  await open(net, 'me', [local, target, remotePerson], { respond, review })
  await net.client('local', 'me').send(say('go'))
  expect(answers).toEqual([true, false, false, false, false])
  expect(review).toHaveBeenCalledTimes(4)
})

test('late watch deduplicates task ids and ignores completed tasks without artifacts', async () => {
  let gets = 0
  const requests: any[] = []
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body) {
      const request = JSON.parse(body)
      requests.push(request)
      if (request.method === 'SendStreamingMessage') {
        yield JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { task: { id: 't1', status: { state: 'TASK_STATE_WORKING' } } },
        })
        return
      }
      gets++
      yield JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          id: 't1',
          status: { state: gets === 1 ? 'TASK_STATE_WORKING' : 'TASK_STATE_COMPLETED' },
        },
      })
    },
  }
  const threadReply = vi.fn()
  const thread: any = {
    thread_id: 'thread:no-artifact', session: 's', peer_id: 'bob', peer_name: 'bob', title: 'T', purpose: 'P',
    origin_session_id: 's', origin_participants: [], origin_last_message: '',
    origin_actor: { kind: 'agent', id: 'me', name: 'me', principalId: 'owner' }, origin_being: 'me',
    report_to: 's', parent_session_id: 's', depth: 1, chain: ['me'], status: 'open', created_at: 1, updated_at: 1,
  }
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    threadFor: () => thread,
    threadReply,
  })
  const send = tool(social, 'contact.send')
  expect(await send({ to: 'bob', text: 'one', title: 'T', purpose: 'P' })).toMatchObject({ status: 'working', task: 't1' })
  expect(await send({ to: 'bob', text: 'two', title: 'T', purpose: 'P' })).toMatchObject({ status: 'working', task: 't1' })
  await vi.waitFor(() => expect(gets).toBeGreaterThanOrEqual(2))
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(threadReply).not.toHaveBeenCalled()
  await social.close()
})


test('late watch stops rescheduling when the connection closes during a poll', async () => {
  let gets = 0
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start: () => () => {},
    async *call(_, body, signal) {
      const request = JSON.parse(body)
      if (request.method === 'SendStreamingMessage') {
        yield JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { task: { id: 't1', status: { state: 'TASK_STATE_WORKING' } } },
        })
        return
      }
      gets++
      await new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    },
  }
  const thread: any = {
    thread_id: 'thread:closing', session: 's', peer_id: 'bob', peer_name: 'bob', title: 'T', purpose: 'P',
    origin_session_id: 's', origin_participants: [], origin_last_message: '',
    origin_actor: { kind: 'agent', id: 'me', name: 'me', principalId: 'owner' }, origin_being: 'me',
    report_to: 's', parent_session_id: 's', depth: 1, chain: ['me'], status: 'open', created_at: 1, updated_at: 1,
  }
  const threadReply = vi.fn()
  const { social } = await open(wire(), 'me', [person('bob')], {
    channels: [channel],
    latePollMs: 1,
    threadFor: () => thread,
    threadReply,
  })
  expect(
    await tool(social, 'contact.send')({ to: 'bob', text: 'hi', title: 'T', purpose: 'P' }),
  ).toMatchObject({ status: 'working', task: 't1' })
  await vi.waitFor(() => expect(gets).toBeGreaterThanOrEqual(1))
  await social.close()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(threadReply).not.toHaveBeenCalled()
})
