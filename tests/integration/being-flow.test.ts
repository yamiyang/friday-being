import { expect, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createClient } from '@kinyo/harness/a2a'
import * as client from '../../packages/being/src/client.js'
import { openBeing } from '../../packages/being/src/index.js'

const model = { baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key', model: 'tiny' }
const identity = (name: string) => ({ name, gender: '', persona: '' })
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => Promise<boolean> | boolean, timeout = 3000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if (await check()) return
    await wait(10)
  }
  throw Error('WAIT_TIMEOUT')
}
function text(content: string) {
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { completion_tokens: 2, prompt_tokens: 4 },
  })
}
function tool(name: string, args: object) {
  return Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          tool_calls: [
            { id: '1', type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
    usage: { completion_tokens: 2, prompt_tokens: 4 },
  })
}
type Step = (body: any) => Response | Promise<Response>
function provider() {
  const steps: Step[] = []
  const calls: any[] = []
  const transport = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    const step = steps.shift()
    if (!step) throw Error('UNEXPECTED_MODEL_CALL')
    return step(body)
  })
  return {
    transport,
    calls,
    push: (...next: Step[]) => steps.push(...next),
    pending: () => steps.length,
  }
}
const ownerContact = {
  id: 'owner',
  kind: 'human' as const,
  name: 'Owner',
  owner: true as const,
  channel: 'wire',
}
function network() {
  const ports = new Map<string, client.ChannelPort>()
  const channel = (self: string): client.Channel => ({
    name: 'wire',
    endToEnd: true,
    start(own) {
      ports.set(self, own)
      return () => {}
    },
    async *call(contact, body, signal) {
      const reply = await ports.get(contact)!.receive(self, body, '1.0', signal)
      if (typeof reply === 'string') yield reply
      else yield* reply
    },
    authorize: (contact, request) => ports.get(contact)!.authorize(self, request),
  })
  const adapter = (self: string, contacts: () => client.Person[]) => ({
    relay: async () => 'ws://relay.invalid',
    open: () => ({
      self,
      owner: 'owner',
      contacts,
      channels: [channel(self)],
      sign: (challenge: string) => self + ':' + challenge,
      verify: (id: string, challenge: string, signature: string) =>
        signature === id + ':' + challenge,
    }),
    close: async () => {},
  })
  return { ports, adapter }
}
type Agent = {
  name: string
  dir: string
  provider: ReturnType<typeof provider>
  rt: Awaited<ReturnType<typeof client.listenRuntime>>
  ipc: ReturnType<typeof client.runtimeClient>
}
async function setupPair(options: { noBody?: boolean } = {}) {
  const net = network()
  const dirs = [
    mkdtempSync(join(tmpdir(), 'being-int-a1-')),
    mkdtempSync(join(tmpdir(), 'being-int-a2-')),
  ]
  const env = {
    FRIDAY_BASE_URL: model.baseURL,
    FRIDAY_MODEL: model.model,
    FRIDAY_API_KEY: model.apiKey,
    FRIDAY_BEING_CRITIC_TOKENS: '0',
  }
  const p1 = provider()
  const p2 = provider()
  const contacts1 = (): client.Person[] => [
    ownerContact,
    { id: 'a2', name: 'A2', kind: 'agent', channel: 'wire', access: 'chat', local: true },
  ]
  const contacts2 = (): client.Person[] => [
    ownerContact,
    { id: 'a1', name: 'A1', kind: 'agent', channel: 'wire', access: 'chat', local: true },
  ]
  const rt1 = await client.listenRuntime(dirs[0]!, env, p1.transport, net.adapter('a1', contacts1))
  const rt2 = await client.listenRuntime(dirs[1]!, env, p2.transport, net.adapter('a2', contacts2))
  const ipc1 = client.runtimeClient(dirs[0]!)
  const ipc2 = client.runtimeClient(dirs[1]!)
  const entry = (name: string, dir: string) => ({
    identity: identity(name),
    model,
    cwd: dir,
    noBody: options.noBody ?? true,
    config: { key: 'fixture' },
  })
  await ipc1.call({
    op: 'channels',
    scope: 'desk1',
    owner: 'dev1',
    entries: [entry('A1', dirs[0]!)],
  })
  await ipc2.call({
    op: 'channels',
    scope: 'desk2',
    owner: 'dev2',
    entries: [entry('A2', dirs[1]!)],
  })
  const a1: Agent = { name: 'A1', dir: dirs[0]!, provider: p1, rt: rt1, ipc: ipc1 }
  const a2: Agent = { name: 'A2', dir: dirs[1]!, provider: p2, rt: rt2, ipc: ipc2 }
  return {
    a1,
    a2,
    net,
    cleanup: async () => {
      await rt1.close()
      await rt2.close()
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    },
  }
}
function sendOwner(agent: Agent, session: string, id: string, message: string) {
  const input = {
    name: agent.name,
    session,
    id,
    identity: identity(agent.name),
    model,
    cwd: agent.dir,
    message,
  }
  const key = { name: agent.name, session, id }
  return agent.ipc.send(
    input,
    (event) => {
      if (event.type === 'approval')
        void agent.ipc.call({ op: 'approve', task: key, id: event.id, allow: true })
    },
    new AbortController().signal,
  )
}
function seedMemory(dir: string, name: string, label: string, detail: string) {
  const file = join(dir, '.friday', 'being', 'memory.sqlite')
  const seed = client.openLibrary(dir, {}, dir, undefined, undefined, null)
  seed.open(identity(name))
  seed.close()
  const db = new DatabaseSync(file)
  const person = openBeing(db, {
    scope: { tenant: 'local', owner: 'self', id: name },
    identity: identity(name),
    now: Date.now,
    allowance: { interactive: 4096 },
    steps: 3,
  })
  person.record({
    id: 'secret-note',
    event: 'secret-note',
    source: 'note',
    label,
    detail,
    expected: 0,
    status: 'claim',
  })
  db.close()
}
function toolNames(body: any): string[] {
  return (body.tools ?? []).map((entry: any) => entry.function?.name ?? entry.name)
}

test(
  'two Beings over real A2A sync titles, keep owner interjections on one row and scope peer tools',
  async () => {
    const { a1, a2, cleanup } = await setupPair()
    try {
      seedMemory(a2.dir, 'A2', 'owner-secret', 'owner private payload')

      let a2PeerBody: any
      let a2ToolBody: any
      let a2SecondPeerBody: any
      let a2SecondToolBody: any
      let a1ReplyBody: any
      let a2ReplyBody: any

      a2.provider.push(
        (body) => {
          a2PeerBody = body
          return tool('session_current', {})
        },
        (body) => {
          a2ToolBody = body
          return text('A2 answer')
        },
      )
      a1.provider.push(
        () => tool('contact_send', { to: 'a2', text: 'hello about Trip', title: 'Trip' }),
        () => text('sent to A2'),
      )
      const first = await sendOwner(a1, 'desk', 'start1', 'hello about Trip')
      expect(first).toMatchObject({ type: 'done', output: 'sent to A2' })

      expect(toolNames(a2PeerBody)).toEqual(
        expect.arrayContaining([
          'memory_read',
          'introspect',
          'session_list',
          'session_read',
          'session_members',
          'session_current',
          'session_rename',
          'contact_send',
        ]),
      )
      expect(a2PeerBody.reasoning_effort).toBeTruthy()
      expect(JSON.stringify(a2PeerBody)).toContain('owner-secret')
      expect(JSON.stringify(a2PeerBody)).not.toContain('owner private payload')
      expect(JSON.stringify(a2ToolBody)).toContain('Trip')
      expect(JSON.stringify(a2ToolBody)).toContain('hello about Trip')
      expect(JSON.stringify(a2ToolBody)).toContain('A1')

      const list1 = await a1.ipc.sessions.list('A1')
      const list2 = await a2.ipc.sessions.list('A2')
      const a1Row = list1.find((row) => row.kind === 'a2a')
      const a2Row = list2.find((row) => row.kind === 'a2a')
      expect(a1Row).toMatchObject({ kind: 'a2a', title: 'Trip' })
      expect(a2Row).toMatchObject({ kind: 'a2a', title: 'Trip' })
      expect(a1Row!.participants.map((actor) => actor.id)).toEqual(['A1', 'a2'])
      expect(a2Row!.participants.map((actor) => actor.id)).toEqual(['A2', 'a1'])
      expect(a1Row!.members).toEqual(
        expect.arrayContaining([{ actorId: 'owner', role: 'observer' }]),
      )
      expect(a2Row!.members).toEqual(
        expect.arrayContaining([{ actorId: 'owner', role: 'observer' }]),
      )
      expect(a1Row!.title).toBe(a2Row!.title)
      expect((await a1.ipc.sessions.read('A1', a1Row!.id)).map((m) => m.text)).toContain(
        'hello about Trip',
      )
      expect(await a2.ipc.sessions.read('A2', a2Row!.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'a1', role: 'user', text: 'hello about Trip', to: 'A2' }),
          expect.objectContaining({ senderId: 'A2', role: 'assistant', text: 'A2 answer', to: 'a1' }),
        ]),
      )

      // Owner interjection in A1's A2A row returns fast while A1 thinks, then A1 replies to owner.
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      a1.provider.push(
        async () => {
          await gate
          return tool('session_read', { session: a1Row!.id, before: '' })
        },
        (body) => {
          a1ReplyBody = body
          return text('A1 reply to owner')
        },
      )
      a2.provider.push(
        () => tool('session_read', { session: a2Row!.id, before: '' }),
        (body) => {
          a2ReplyBody = body
          return text('A2 reply to owner')
        },
      )
      const a2CallsBefore = a2.provider.calls.length
      const a1CallsBefore = a1.provider.calls.length
      const started = Date.now()
      const interjected = await a1.ipc.call({
        op: 'sessions.interject',
        name: 'A1',
        session: a1Row!.id,
        text: 'owner note for A1',
        to: 'A1',
      })
      expect(Date.now() - started).toBeLessThan(1500)
      expect(interjected).toMatchObject({ senderId: 'owner', text: 'owner note for A1', to: 'A1' })
      await waitFor(() => a1.provider.calls.length > a1CallsBefore)
      release()
      await waitFor(async () =>
        (await a1.ipc.sessions.read('A1', a1Row!.id)).some(
          (m) => m.role === 'assistant' && m.text === 'A1 reply to owner',
        ),
      )
      expect(JSON.stringify(a1.provider.calls.at(-1))).toContain('owner note for A1')
      expect(JSON.stringify(a1.provider.calls.at(-1))).toContain('hello about Trip')
      expect(JSON.stringify(a1ReplyBody)).toContain('owner note for A1')
      const a1Messages = await a1.ipc.sessions.read('A1', a1Row!.id)
      expect(a1Messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'owner', role: 'user', text: 'owner note for A1', to: 'A1' }),
          expect.objectContaining({ senderId: 'A1', role: 'assistant', text: 'A1 reply to owner', to: 'owner' }),
        ]),
      )
      const db1 = new DatabaseSync(join(a1.dir, '.friday', 'being', 'memory.sqlite'))
      expect(
        (db1.prepare('SELECT COUNT(*) AS n FROM session_messages_v1 WHERE session=? AND pending=1').get(a1Row!.id) as { n: number }).n,
      ).toBe(0)
      db1.close()
      expect(a2.provider.calls.length).toBe(a2CallsBefore)

      // Owner interjection in A2's row wakes only A2.
      const a1CallsBefore2 = a1.provider.calls.length
      await a2.ipc.call({
        op: 'sessions.interject',
        name: 'A2',
        session: a2Row!.id,
        text: 'owner note for A2',
        to: 'A2',
      })
      await waitFor(async () =>
        (await a2.ipc.sessions.read('A2', a2Row!.id)).some(
          (m) => m.role === 'assistant' && m.text === 'A2 reply to owner',
        ),
      )
      expect(JSON.stringify(a2ReplyBody)).toContain('owner note for A2')
      expect(a1.provider.calls.length).toBe(a1CallsBefore2)
      expect(await a2.ipc.sessions.read('A2', a2Row!.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'owner', role: 'user', text: 'owner note for A2', to: 'A2' }),
          expect.objectContaining({ senderId: 'A2', role: 'assistant', text: 'A2 reply to owner', to: 'owner' }),
        ]),
      )

      // A1 sending to A2 still triggers A2 normally, and A2's peer turn can read owner interjections.
      a2.provider.push(
        (body) => {
          a2SecondPeerBody = body
          return tool('session_current', {})
        },
        (body) => {
          a2SecondToolBody = body
          return text('A2 answer 2')
        },
      )
      a1.provider.push(
        () => tool('contact_send', { to: 'a2', text: 'follow up about Trip', title: '' }),
        () => text('sent follow up'),
      )
      const follow = await sendOwner(a1, 'desk', 'follow1', 'follow up about Trip')
      expect(follow).toMatchObject({ type: 'done', output: 'sent follow up' })
      expect(JSON.stringify(a2SecondPeerBody)).toContain('follow up about Trip')
      expect(JSON.stringify(a2SecondToolBody)).toContain('owner note for A2')
      expect(JSON.stringify(a2SecondToolBody)).toContain('hello about Trip')
      expect(JSON.stringify(a2SecondToolBody)).toContain('A1')
      expect(await a2.ipc.sessions.read('A2', a2Row!.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'A2', role: 'assistant', text: 'A2 answer 2', to: 'a1' }),
        ]),
      )
      const a1AfterFollow = await a1.ipc.sessions.read('A1', a1Row!.id)
      expect(a1AfterFollow.some((m) => m.senderId === 'a2')).toBe(false)
    } finally {
      await cleanup()
    }
  },
  20000,
)

test(
  'A2A background work returns working fast, queues a new message, keeps failed messages and titles legacy contexts',
  async () => {
    const { a2, net, cleanup } = await setupPair()
    try {
      const port = net.ports.get('a2')!
      const remote = createClient(async function* (body, signal) {
        const reply = await port.receive('a1', body, '1.0', signal)
        if (typeof reply === 'string') yield reply
        else yield* reply
      })
      let release!: (response: Response) => void
      a2.provider.push(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve
          }),
      )
      const send = (
        id: string,
        content: string,
        contextId = 'ctx-long',
        metadata?: Record<string, string>,
      ) =>
        remote.send({
          message: {
            messageId: id,
            role: 'ROLE_USER',
            contextId,
            parts: [{ text: content }],
            ...(metadata ? { metadata } : {}),
          },
        })
      const t0 = Date.now()
      const first = await send('m1', 'first long thought', 'ctx-long', {
        sessionTitle: 'Long think',
      })
      expect(Date.now() - t0).toBeLessThan(1500)
      expect(first.task!.status.state).toBe('TASK_STATE_WORKING')

      const second = await send('m2', 'second queued message', 'ctx-long')
      expect(second.task!.status.state).toBe('TASK_STATE_WORKING')

      const row = (await a2.ipc.sessions.list('A2')).find((item) => item.kind === 'a2a')!
      expect(row).toMatchObject({ title: 'Long think' })
      await waitFor(async () => {
        const texts = (await a2.ipc.sessions.read('A2', row.id)).map((m) => m.text)
        return texts.includes('first long thought') && texts.includes('second queued message')
      })

      expect((await remote.get(first.task!.id)).status.state).toBe('TASK_STATE_WORKING')
      expect((await remote.get(second.task!.id)).status.state).toBe('TASK_STATE_WORKING')
      a2.provider.push(() => text('second answered'))
      release(new Response('model failed', { status: 500 }))
      await waitFor(async () => (await remote.get(first.task!.id)).status.state === 'TASK_STATE_FAILED')
      await waitFor(async () => (await remote.get(second.task!.id)).status.state === 'TASK_STATE_COMPLETED')
      const secondTask = await remote.get(second.task!.id)
      expect(JSON.stringify(secondTask.artifacts)).toContain('second answered')
      await waitFor(async () => {
        const messages = await a2.ipc.sessions.read('A2', row.id)
        return messages.some((m) => m.role === 'assistant' && m.text === 'second answered')
      })
      const messages = await a2.ipc.sessions.read('A2', row.id)
      expect(messages.map((m) => m.text)).toEqual(
        expect.arrayContaining(['first long thought', 'second queued message', 'second answered']),
      )
      expect(messages.find((m) => m.text === 'first long thought')).toMatchObject({
        senderId: 'a1',
        role: 'user',
        to: 'A2',
      })

      // A legacy peer sends no title metadata; the topic becomes the session title.
      a2.provider.push(() => text('legacy answer'))
      const legacy = await send('m3', 'legacy topic', 'ctx-legacy')
      expect(legacy.task).toBeTruthy()
      await waitFor(async () => (await remote.get(legacy.task!.id)).status.state === 'TASK_STATE_COMPLETED')
      const legacyTask = await remote.get(legacy.task!.id)
      expect(JSON.stringify(legacyTask.artifacts)).toContain('legacy answer')
      await waitFor(async () => {
        const legacyRow = (await a2.ipc.sessions.list('A2')).find(
          (item) => item.kind === 'a2a' && item.title === 'legacy topic',
        )
        if (!legacyRow) return false
        return (await a2.ipc.sessions.read('A2', legacyRow.id)).some(
          (m) => m.text === 'legacy answer',
        )
      })
    } finally {
      await cleanup()
    }
  },
  20000,
)


test(
  'a same-owner local Being peer uses its private Body through real runtime, IPC and A2A',
  async () => {
    const { a1, a2, cleanup } = await setupPair({ noBody: false })
    try {
      const seed = client.openLibrary(a2.dir, {}, a2.dir, undefined, undefined, null)
      seed.bodies.transfer('A2', 'private')
      seed.close()
      const plan = join(a2.dir, 'plan.txt')
      const { writeFileSync } = await import('node:fs')
      writeFileSync(plan, 'local body plan')
      let a2ToolBody: any
      a2.provider.push(
        (body) => {
          a2ToolBody = body
          return tool('fs_read', { path: 'plan.txt' })
        },
        (body) => {
          expect(JSON.stringify(body)).toContain('local body plan')
          return text('read the local plan')
        },
      )
      let a1ToolBody: any
      a1.provider.push(
        () => tool('contact_send', { to: 'A2', text: 'read plan', title: 'Local' }),
        (body) => {
          a1ToolBody = body
          return text('sent local request')
        },
      )
      const result = await sendOwner(a1, 'desk', 'local-body-1', 'ask A2 to read')
      expect(result).toMatchObject({ type: 'done', output: 'sent local request' })
      expect(toolNames(a2ToolBody)).toEqual(
        expect.arrayContaining([
          'fs_read',
          'fs_write',
          'fs_edit',
          'fs_apply_patch',
          'fs_grep',
          'fs_glob',
          'fs_list',
          'sandbox_exec',
        ]),
      )
      expect(JSON.stringify(a1ToolBody)).toContain('read the local plan')
      const row = (await a2.ipc.sessions.list('A2')).find((item) => item.kind === 'a2a')!
      expect(row.title).toBe('Local')
      await waitFor(async () =>
        (await a2.ipc.sessions.read('A2', row.id)).some(
          (m) => m.role === 'assistant' && m.text === 'read the local plan',
        ),
      )
    } finally {
      await cleanup()
    }
  },
  20000,
)

test(
  'runtime mock LLM resolves unique names and addresses and sees structured target errors',
  async () => {
    const { a1, a2, cleanup } = await setupPair()
    try {
      a2.provider.push(() => text('reply one'), () => text('reply two'))
      a1.provider.push(
        () => tool('contact_send', { to: 'A2', text: 'hello by name', title: 'Name' }),
        () => text('sent by name'),
      )
      expect(await sendOwner(a1, 'desk', 'resolve-1', 'send by name')).toMatchObject({
        type: 'done',
        output: 'sent by name',
      })
      expect(JSON.stringify(a1.provider.calls[1])).toContain('reply one')

      a1.provider.push(
        () => tool('contact_send', { to: 'being:a2', text: 'hello by address', title: 'Address' }),
        () => text('sent by address'),
      )
      expect(await sendOwner(a1, 'desk', 'resolve-2', 'send by address')).toMatchObject({
        type: 'done',
        output: 'sent by address',
      })
      expect(JSON.stringify(a1.provider.calls[3])).toContain('reply two')

      let errorBody: any
      a1.provider.push(
        () => tool('contact_send', { to: 'Nobody', text: 'hello', title: 'Missing' }),
        (body) => {
          errorBody = body
          return text('handled missing')
        },
      )
      expect(await sendOwner(a1, 'desk', 'resolve-3', 'send to unknown')).toMatchObject({
        type: 'done',
        output: 'handled missing',
      })
      const serialized = JSON.stringify(errorBody)
      expect(serialized).toContain('NOT_FOUND')
      expect(serialized).toContain('Nobody')
      expect(serialized).toContain('contact.list')
    } finally {
      await cleanup()
    }
  },
  20000,
)
