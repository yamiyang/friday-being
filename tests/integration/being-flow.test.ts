import { expect, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createClient } from '@kinyo/harness/a2a'
import * as client from '../../packages/being/src/client.js'
import { openBeing } from '../../packages/being/src/index.js'
import { digest } from '../../packages/being/src/store.js'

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
async function setupPair(options: { noBody?: boolean; env?: NodeJS.ProcessEnv } = {}) {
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
    FRIDAY_BEING_LATE_POLL_MS: '600000',
    ...options.env,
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
    env,
    contacts1,
    contacts2,
    entry,
    cleanup: async () => {
      await rt1.close()
      await rt2.close()
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    },
  }
}
async function setupTrio(options: { env?: NodeJS.ProcessEnv } = {}) {
  const net = network()
  const dirs = ['t1', 't2', 't3'].map((name) => mkdtempSync(join(tmpdir(), 'being-int-' + name + '-')))
  const env = {
    FRIDAY_BASE_URL: model.baseURL,
    FRIDAY_MODEL: model.model,
    FRIDAY_API_KEY: model.apiKey,
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_LATE_POLL_MS: '600000',
    ...options.env,
  }
  const p1 = provider()
  const p2 = provider()
  const p3 = provider()
  const contacts1 = (): client.Person[] => [
    ownerContact,
    { id: 'a2', name: 'A2', kind: 'agent', channel: 'wire', access: 'chat', local: true },
  ]
  const contacts2 = (): client.Person[] => [
    ownerContact,
    { id: 'a1', name: 'A1', kind: 'agent', channel: 'wire', access: 'chat', local: true },
    { id: 'a3', name: 'A3', kind: 'agent', channel: 'wire', access: 'chat', local: true },
  ]
  const contacts3 = (): client.Person[] => [
    ownerContact,
    { id: 'a2', name: 'A2', kind: 'agent', channel: 'wire', access: 'chat', local: true },
  ]
  const rt1 = await client.listenRuntime(dirs[0]!, env, p1.transport, net.adapter('a1', contacts1))
  const rt2 = await client.listenRuntime(dirs[1]!, env, p2.transport, net.adapter('a2', contacts2))
  const rt3 = await client.listenRuntime(dirs[2]!, env, p3.transport, net.adapter('a3', contacts3))
  const ipc1 = client.runtimeClient(dirs[0]!)
  const ipc2 = client.runtimeClient(dirs[1]!)
  const ipc3 = client.runtimeClient(dirs[2]!)
  const entry = (name: string, dir: string) => ({
    identity: identity(name), model, cwd: dir, noBody: true, config: { key: 'fixture' },
  })
  await ipc1.call({ op: 'channels', scope: 'desk1', owner: 'dev1', entries: [entry('A1', dirs[0]!)] })
  await ipc2.call({ op: 'channels', scope: 'desk2', owner: 'dev2', entries: [entry('A2', dirs[1]!)] })
  await ipc3.call({ op: 'channels', scope: 'desk3', owner: 'dev3', entries: [entry('A3', dirs[2]!)] })
  const a1: Agent = { name: 'A1', dir: dirs[0]!, provider: p1, rt: rt1, ipc: ipc1 }
  const a2: Agent = { name: 'A2', dir: dirs[1]!, provider: p2, rt: rt2, ipc: ipc2 }
  const a3: Agent = { name: 'A3', dir: dirs[2]!, provider: p3, rt: rt3, ipc: ipc3 }
  return {
    a1, a2, a3, net, env,
    cleanup: async () => {
      await rt1.close()
      await rt2.close()
      await rt3.close()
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
        () => tool('contact_send', { to: 'a2', text: 'hello about Trip', title: 'Trip', purpose: 'Achieve the thread goal and report the result' }),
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
      const a1Row = list1.find((row) => row.id === 'desk')!
      const a2Row = list2.find((row) => row.kind === 'a2a')!
      expect(list1.some((row) => row.kind === 'a2a')).toBe(false)
      expect(a1Row).toMatchObject({ id: 'desk', kind: 'human' })
      const a1Threads = await a1.ipc.call({ op: 'sessions.threads', name: 'A1', session: 'desk' })
      expect(a1Threads).toEqual([
        expect.objectContaining({
          title: 'Trip',
          purpose: 'Achieve the thread goal and report the result',
          origin_session_id: 'desk',
          origin_being: 'A1',
          report_to: 'desk',
        }),
      ])
      const threadId = a1Threads[0]!.thread_id
      expect(a2Row).toMatchObject({ kind: 'a2a', title: 'Trip', parent_session_id: 'desk', thread_id: threadId })
      expect(a2Row.participants.map((actor) => actor.id)).toEqual(['A2', 'a1'])
      expect(a2Row.members).toEqual(expect.arrayContaining([{ actorId: 'owner', role: 'observer' }]))
      expect(await a1.ipc.sessions.read('A1', 'desk', { view: 'all' })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'owner', role: 'user', text: 'hello about Trip' }),
          expect.objectContaining({
            senderId: 'A1',
            role: 'assistant',
            text: 'hello about Trip',
            thread_id: threadId,
            from: 'A1',
            to: 'a2',
            kind: 'a2a',
            visibility: 'thread',
          }),
        ]),
      )
      expect(await a2.ipc.sessions.read('A2', a2Row.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            senderId: 'a1',
            role: 'user',
            text: 'hello about Trip',
            to: 'A2',
            thread_id: threadId,
            from: 'a1',
            kind: 'a2a',
            visibility: 'thread',
          }),
          expect.objectContaining({
            senderId: 'A2',
            role: 'assistant',
            text: 'A2 answer',
            to: 'a1',
            thread_id: threadId,
            from: 'A2',
            kind: 'a2a',
            visibility: 'thread',
          }),
        ]),
      )
      const a2Projection = await a2.ipc.call({ op: 'sessions.threads', name: 'A2', session: a2Row.id })
      expect(a2Projection).toEqual([
        expect.objectContaining({
          thread_id: threadId,
          title: 'Trip',
          purpose: 'Achieve the thread goal and report the result',
          origin_being: 'A1',
          origin_last_message: '',
        }),
      ])

      a2.provider.push(
        () => tool('session_read', { session: a2Row.id, before: '' }),
        (body) => {
          a2ReplyBody = body
          return text('A2 reply to owner')
        },
      )

      // Owner interjection in A2's row wakes only A2.
      const a1CallsBefore2 = a1.provider.calls.length
      await a2.ipc.call({
        op: 'sessions.interject',
        name: 'A2',
        session: a2Row.id,
        text: 'owner note for A2',
        to: 'A2',
      })
      await waitFor(async () =>
        (await a2.ipc.sessions.read('A2', a2Row.id)).some(
          (m) => m.role === 'assistant' && m.text === 'A2 reply to owner',
        ),
      )
      expect(JSON.stringify(a2ReplyBody)).toContain('owner note for A2')
      expect(a1.provider.calls.length).toBe(a1CallsBefore2)
      expect(await a2.ipc.sessions.read('A2', a2Row.id)).toEqual(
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
        () => tool('contact_send', { to: 'a2', text: 'follow up about Trip', title: '', purpose: 'Achieve the thread goal and report the result' }),
        () => text('sent follow up'),
      )
      const follow = await sendOwner(a1, 'desk', 'follow1', 'follow up about Trip')
      expect(follow).toMatchObject({ type: 'done', output: 'sent follow up' })
      expect(JSON.stringify(a2SecondPeerBody)).toContain('follow up about Trip')
      expect(JSON.stringify(a2SecondToolBody)).toContain('owner note for A2')
      expect(JSON.stringify(a2SecondToolBody)).toContain('hello about Trip')
      expect(JSON.stringify(a2SecondToolBody)).toContain('A1')
      expect(await a2.ipc.sessions.read('A2', a2Row.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'A2', role: 'assistant', text: 'A2 answer 2', to: 'a1' }),
        ]),
      )
      const a1OwnerView = await a1.ipc.sessions.read('A1', a1Row!.id)
      expect(a1OwnerView.every((m) => m.visibility === 'owner')).toBe(true)
      expect(a1OwnerView.some((m) => m.senderId === 'a2')).toBe(false)
      const a1ThreadView = await a1.ipc.sessions.read('A1', a1Row!.id, {
        view: 'thread',
        threadId,
      })
      expect(a1ThreadView.every((m) => m.thread_id === threadId && m.visibility === 'thread')).toBe(
        true,
      )
      expect(a1ThreadView).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            senderId: 'a2',
            role: 'user',
            thread_id: threadId,
            from: 'a2',
            to: 'A1',
            kind: 'a2a',
            visibility: 'thread',
          }),
        ]),
      )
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
        () => tool('contact_send', { to: 'A2', text: 'read plan', title: 'Local', purpose: 'Achieve the thread goal and report the result' }),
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
        () => tool('contact_send', { to: 'A2', text: 'hello by name', title: 'Name', purpose: 'Achieve the thread goal and report the result' }),
        () => text('sent by name'),
      )
      expect(await sendOwner(a1, 'desk', 'resolve-1', 'send by name')).toMatchObject({
        type: 'done',
        output: 'sent by name',
      })
      expect(JSON.stringify(a1.provider.calls[1])).toContain('reply one')

      a1.provider.push(
        () => tool('contact_send', { to: 'being:a2', text: 'hello by address', title: 'Address', purpose: 'Achieve the thread goal and report the result' }),
        () => text('sent by address'),
      )
      expect(await sendOwner(a1, 'desk', 'resolve-2', 'send by address')).toMatchObject({
        type: 'done',
        output: 'sent by address',
      })
      expect(JSON.stringify(a1.provider.calls[3])).toContain('reply two')

      let errorBody: any
      a1.provider.push(
        () => tool('contact_send', { to: 'Nobody', text: 'hello', title: 'Missing', purpose: 'Achieve the thread goal and report the result' }),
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


test(
  'A2 recovers A2A after a hung turn, peer restart and a stopped session',
  async () => {
    const { a1, a2, net, env, contacts1, entry, cleanup } = await setupPair({
      env: { FRIDAY_BEING_A2A_TIMEOUT_MS: '30' },
    })
    try {
      // First A2 turn ignores abort and hangs: the A2A timeout must release A2's guest and reply FAILED.
      a2.provider.push(() => new Promise<Response>(() => {}))
      a1.provider.push(
        () => tool('contact_send', { to: 'a2', text: 'first hangs', title: 'Hang', purpose: 'Achieve the thread goal and report the result' }),
        () => text('reported'),
      )
      const first = await sendOwner(a1, 'desk', 'hung-1', 'send first')
      expect(first).toMatchObject({ type: 'done', output: 'reported' })
      const a2Sessions = await a2.ipc.sessions.list('A2')
      const a2Session = a2Sessions.find((row) => row.title === 'Hang')
      expect(a2Session).toBeDefined()
      const afterTimeout = await a2.ipc.call({ op: 'lifecycle.status', name: 'A2' })
      expect(
        afterTimeout.events.some(
          (event: any) =>
            event.type === 'a2a.respond' &&
            event.data.event === 'done' &&
            event.data.timedOut === true &&
            event.data.guest === 0,
        ),
      ).toBe(true)
      const a2Status = await a2.ipc.call({ op: 'sessions.stop', name: 'A2', session: a2Session!.id })
      expect(a2Status).toBe(true)

      // Simulate Chat restarting: close A1's runtime and open a fresh one on the same home.
      await a1.rt.close()
      const rt1b = await client.listenRuntime(a1.dir, env, a1.provider.transport, net.adapter('a1', contacts1))
      a1.rt = rt1b
      await a1.ipc.call({
        op: 'channels',
        scope: 'desk1',
        owner: 'dev1',
        entries: [entry('A1', a1.dir)],
      })

      // A2 still answers a new A2A message and its stopped session wakes back to idle.
      a2.provider.push(() => text('A2 recovered'))
      a1.provider.push(
        () => tool('contact_send', { to: 'a2', text: 'after restart', title: 'Recovered', purpose: 'Achieve the thread goal and report the result' }),
        () => text('sent after restart'),
      )
      const second = await sendOwner(a1, 'desk', 'hung-2', 'send second')
      expect(second).toMatchObject({ type: 'done', output: 'sent after restart' })
      const rows = await a2.ipc.sessions.list('A2')
      const recovered = rows.find((row) => row.title === 'Recovered')
      expect(recovered).toBeDefined()
      expect(recovered!.status).toBe('idle')
      expect(await a2.ipc.sessions.read('A2', recovered!.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'user', text: 'after restart' }),
          expect.objectContaining({ role: 'assistant', text: 'A2 recovered' }),
        ]),
      )
      const afterRecovery = await a2.ipc.call({ op: 'lifecycle.status', name: 'A2' })
      expect(
        afterRecovery.events.some(
          (event: any) =>
            event.type === 'a2a.respond' &&
            event.data.event === 'done' &&
            event.data.aborted === false &&
            event.data.guest === 0,
        ),
      ).toBe(true)
    } finally {
      await cleanup()
    }
  },
)

test(
  'A2A thread stays in origin session, projects only thread messages to the peer, wakes the same session, and closed threads store late replies without waking',
  async () => {
    const { a1, a2, env, cleanup } = await setupPair({
      env: { FRIDAY_BEING_LATE_POLL_MS: '5', FRIDAY_BEING_REPLY_WAIT_MS: '30' },
    })
    try {
      let release1!: () => void
      const gate1 = new Promise<void>((resolve) => (release1 = resolve))
      let a2Body: any
      a2.provider.push(async (body) => {
        a2Body = body
        await gate1
        return text('A2 late answer')
      })
      let wakeBody: any
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'public question',
            title: 'Trip',
            purpose: 'Plan the trip and report the result',
          }),
        () => text('sent'),
        (body) => {
          wakeBody = body
          return text('handled late reply')
        },
      )
      const first = await sendOwner(a1, 'desk', 'owner-1', 'owner secret hello')
      expect(first).toMatchObject({ type: 'done', output: 'sent' })
      const list1 = await a1.ipc.sessions.list('A1')
      expect(list1.some((row) => row.kind === 'a2a')).toBe(false)
      const threads1 = await a1.ipc.sessions.threads('A1', 'desk')
      expect(threads1).toEqual([
        expect.objectContaining({
          title: 'Trip',
          purpose: 'Plan the trip and report the result',
          origin_session_id: 'desk',
          origin_being: 'A1',
        }),
      ])
      const threadId = threads1[0]!.thread_id
      const ownerBefore = await a1.ipc.sessions.read('A1', 'desk')
      expect(ownerBefore.every((m) => m.visibility === 'owner')).toBe(true)
      expect(JSON.stringify(ownerBefore)).not.toContain('public question')
      expect(
        (await a1.ipc.sessions.read('A1', 'desk', { view: 'thread', threadId })).map((m) => m.text),
      ).toContain('public question')
      expect(JSON.stringify(a2Body)).toContain('Plan the trip and report the result')
      expect(JSON.stringify(a2Body)).toContain('public question')
      expect(JSON.stringify(a2Body)).not.toContain('owner secret hello')

      const list2 = await a2.ipc.sessions.list('A2')
      const projection = list2.find((row) => row.kind === 'a2a')!
      expect(projection).toMatchObject({ title: 'Trip', parent_session_id: 'desk', thread_id: threadId })
      const projectionMessages = await a2.ipc.sessions.read('A2', projection.id)
      expect(projectionMessages.map((m) => m.text)).toEqual(['public question'])
      expect(projectionMessages.every((m) => m.visibility === 'thread')).toBe(true)
      expect(JSON.stringify(projectionMessages)).not.toContain('owner secret hello')

      release1()
      await waitFor(() => wakeBody)
      await waitFor(async () =>
        (await a2.ipc.sessions.read('A2', projection.id)).some((m) => m.text === 'A2 late answer'),
      )
      const projectionAfter = await a2.ipc.sessions.read('A2', projection.id)
      expect(projectionAfter.map((m) => m.text)).toEqual(['public question', 'A2 late answer'])
      expect(JSON.stringify(projectionAfter)).not.toContain('owner secret hello')
      expect(JSON.stringify(wakeBody)).toContain('A2 late answer')
      expect(JSON.stringify(wakeBody)).toContain('Plan the trip and report the result')
      expect(JSON.stringify(wakeBody)).toContain('owner secret hello')
      await waitFor(async () =>
        (await a1.ipc.sessions.list('A1')).some((row) => row.id === 'desk' && row.status === 'idle'),
      )
      const ownerAfter = await a1.ipc.sessions.read('A1', 'desk')
      expect(JSON.stringify(ownerAfter)).not.toContain('A2 late answer')
      const threadAfter = await a1.ipc.sessions.read('A1', 'desk', { view: 'thread', threadId })
      expect(threadAfter).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            senderId: 'a2',
            role: 'user',
            text: 'A2 late answer',
            thread_id: threadId,
            from: 'a2',
            to: 'A1',
            kind: 'a2a',
            visibility: 'thread',
          }),
          expect.objectContaining({
            senderId: 'A1',
            role: 'assistant',
            text: 'public question',
            thread_id: threadId,
            from: 'A1',
            to: 'a2',
            kind: 'a2a',
            visibility: 'thread',
          }),
        ]),
      )

      // A second explicit title/purpose creates a parallel thread for the same peer.
      let release2!: () => void
      const gate2 = new Promise<void>((resolve) => (release2 = resolve))
      a2.provider.push(async () => {
        await gate2
        return text('closed late answer')
      })
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'second question',
            title: 'Second',
            purpose: 'Second outcome to report back',
          }),
        () => text('second sent'),
      )
      const second = await sendOwner(a1, 'desk', 'owner-2', 'another owner message')
      expect(second).toMatchObject({ type: 'done', output: 'second sent' })
      const threads2 = await a1.ipc.sessions.threads('A1', 'desk')
      const secondThread = threads2.find((t) => t.title === 'Second')!
      expect(secondThread).toBeDefined()
      expect(secondThread.thread_id).not.toBe(threadId)
      a1.provider.push(
        () => tool('thread_close', { thread_id: secondThread.thread_id }),
        () => text('closed'),
      )
      const closed = await sendOwner(a1, 'desk', 'owner-3', 'close second thread')
      expect(closed).toMatchObject({ type: 'done', output: 'closed' })
      const callsBeforeLate = a1.provider.calls.length
      release2()
      await waitFor(async () =>
        (await a1.ipc.sessions.read('A1', 'desk', {
          view: 'thread',
          threadId: secondThread.thread_id,
        })).some((m) => m.text === 'closed late answer'),
      )
      await wait(80)
      expect(a1.provider.calls.length).toBe(callsBeforeLate)
      const secondView = await a1.ipc.sessions.read('A1', 'desk', {
        view: 'thread',
        threadId: secondThread.thread_id,
      })
      expect(secondView.map((m) => m.text)).toEqual(['second question', 'closed late answer'])
      expect(secondView.every((m) => m.thread_id === secondThread.thread_id)).toBe(true)
      const ownerFinal = await a1.ipc.sessions.read('A1', 'desk')
      expect(JSON.stringify(ownerFinal)).not.toContain('closed late answer')
      expect(JSON.stringify(ownerFinal)).not.toContain('second question')
      // Each new projection on A2 is an isolated session.
      const projections2 = (await a2.ipc.sessions.list('A2')).filter((row) => row.kind === 'a2a')
      expect(projections2).toHaveLength(2)
      const secondProjection = projections2.find((row) => row.thread_id === secondThread.thread_id)!
      expect(secondProjection.id).not.toBe(projection.id)
      const secondProjectionMessages = await a2.ipc.sessions.read('A2', secondProjection.id)
      expect(secondProjectionMessages.map((m) => m.text)).toEqual(['second question', 'closed late answer'])
      expect(secondProjectionMessages.every((m) => m.thread_id === secondThread.thread_id)).toBe(true)
      expect(JSON.stringify(secondProjectionMessages)).not.toContain('public question')
      expect(env.FRIDAY_BEING_LATE_POLL_MS).toBe('5')
    } finally {
      await cleanup()
    }
  },
  20000,
)


test(
  'three-layer A2A chain keeps each projection isolated and only explicit replies climb back',
  async () => {
    const { a1, a2, a3, cleanup } = await setupTrio({
      env: { FRIDAY_BEING_LATE_POLL_MS: '5', FRIDAY_BEING_REPLY_WAIT_MS: '30' },
    })
    try {
      let release3!: () => void
      const gate3 = new Promise<void>((resolve) => (release3 = resolve))
      let a3Body: any
      a3.provider.push(async (body) => {
        a3Body = body
        await gate3
        return text('A3 secret code 42')
      })
      let a2P2Body: any
      a2.provider.push(
        (body) => {
          a2P2Body = body
          return tool('contact_send', {
            to: 'a3',
            text: 'A3 what is the code?',
            title: 'A2-to-A3',
            purpose: 'Ask A3 for the code and report back',
          })
        },
        () => text('a2 sent to a3'),
      )
      let a1FirstBody: any
      a1.provider.push(
        (body) => {
          a1FirstBody = body
          return tool('contact_send', {
            to: 'a2',
            text: 'please ask A3 for the secret code',
            title: 'S1-to-A2',
            purpose: 'Ask A2 to get the answer from A3 and report back',
          })
        },
        () => text('a1 sent'),
      )
      const first = await sendOwner(a1, 's1', 'owner-1', 'S1 owner secret context')
      expect(first).toMatchObject({ type: 'done', output: 'a1 sent' })
      await waitFor(() => a3Body)
      await waitFor(async () =>
        (await a2.ipc.sessions.list('A2')).some((row) => row.kind === 'a2a' && row.status === 'idle'),
      )
      const a1Threads = await a1.ipc.sessions.threads('A1', 's1')
      expect(a1Threads).toHaveLength(1)
      const t12 = a1Threads[0]!.thread_id
      const list2 = await a2.ipc.sessions.list('A2')
      const p2 = list2.find((row) => row.kind === 'a2a')!
      expect(p2).toMatchObject({ parent_session_id: 's1', thread_id: t12 })
      const a2Threads = await a2.ipc.sessions.threads('A2', p2.id)
      const t23 = a2Threads.find((t) => t.title === 'A2-to-A3')!
      expect(t23).toMatchObject({
        parent_session_id: p2.id,
        depth: 2,
        chain: ['A1', 'A2'],
        purpose: 'Ask A3 for the code and report back',
      })
      expect(a2Threads.find((t) => t.thread_id === t12)).toMatchObject({ depth: 1, chain: ['A1'] })
      const p3 = (await a3.ipc.sessions.list('A3')).find((row) => row.kind === 'a2a')!
      expect(p3).toMatchObject({ parent_session_id: p2.id, thread_id: t23.thread_id })
      expect((await a3.ipc.sessions.read('A3', p3.id)).map((m) => m.text)).toEqual([
        'A3 what is the code?',
      ])
      expect(JSON.stringify(a3Body)).toContain('Ask A3 for the code and report back')
      expect(JSON.stringify(a3Body)).toContain('A3 what is the code?')
      expect(JSON.stringify(a3Body)).not.toContain('S1 owner secret context')
      expect(JSON.stringify(a3Body)).not.toContain('please ask A3 for the secret code')
      expect(JSON.stringify(a2P2Body)).not.toContain('S1 owner secret context')
      expect(JSON.stringify(a1FirstBody)).toContain('S1 owner secret context')

      // a2's P2 context contains T12 and T23, but no S1 owner history.
      const p2Messages = await a2.ipc.sessions.read('A2', p2.id)
      expect(p2Messages.map((m) => m.text)).toEqual(
        expect.arrayContaining(['please ask A3 for the secret code', 'A3 what is the code?']),
      )
      expect(JSON.stringify(p2Messages)).not.toContain('S1 owner secret context')
      expect(await a2.ipc.sessions.list('A2')).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 's1' })]),
      )

      // a1 cannot see T23 in any view or session metadata.
      const a1All = await a1.ipc.sessions.read('A1', 's1', { view: 'all' })
      expect(JSON.stringify(a1All)).not.toContain('A3 what is the code?')
      expect(JSON.stringify(a1All)).not.toContain('A2-to-A3')
      expect(JSON.stringify(await a1.ipc.sessions.list('A1'))).not.toContain(t23.thread_id)
      expect(JSON.stringify(await a1.ipc.sessions.threads('A1', 's1'))).not.toContain(t23.thread_id)
      expect((await a1.ipc.sessions.read('A1', 's1')).every((m) => m.visibility === 'owner')).toBe(true)

      // a3 replies into T23 -> wakes a2 in P2; a2 explicitly sends T12 to a1 -> wakes a1 in S1.
      let a2WakeBody: any
      let a1WakeBody: any
      a2.provider.push(
        (body) => {
          a2WakeBody = body
          return tool('contact_send', {
            to: 'a1',
            text: 'A3 says code 42',
            title: '',
            purpose: '',
            thread_id: t12,
          })
        },
        () => tool('thread_close', { thread_id: t12 }),
        () => text('a2 reported to a1'),
      )
      a1.provider.push(
        (body) => {
          a1WakeBody = body
          return text('A1 saw report')
        },
      )
      release3()
      await waitFor(() => a2WakeBody)
      await waitFor(() => a1WakeBody)
      expect(JSON.stringify(a2WakeBody)).toContain('A3 secret code 42')
      expect(JSON.stringify(a2WakeBody)).toContain('please ask A3 for the secret code')
      expect(JSON.stringify(a2WakeBody)).not.toContain('S1 owner secret context')
      expect(JSON.stringify(a1WakeBody)).toContain('A3 says code 42')
      expect(JSON.stringify(a1WakeBody)).toContain('S1 owner secret context')
      expect(JSON.stringify(a1WakeBody)).toContain('Ask A2 to get the answer from A3 and report back')
      // a2's report is in T12 thread view, not a1 owner view.
      await waitFor(async () =>
        (await a1.ipc.sessions.read('A1', 's1', { view: 'thread', threadId: t12 })).some(
          (m) => m.text === 'A3 says code 42',
        ),
      )
      const a1OwnerFinal = await a1.ipc.sessions.read('A1', 's1')
      expect(JSON.stringify(a1OwnerFinal)).not.toContain('A3 says code 42')
      const a1ThreadFinal = await a1.ipc.sessions.read('A1', 's1', { view: 'thread', threadId: t12 })
      expect(a1ThreadFinal.map((m) => m.text)).toEqual(
        expect.arrayContaining(['please ask A3 for the secret code', 'A3 says code 42', 'A1 saw report']),
      )
      expect(JSON.stringify(a1ThreadFinal)).not.toContain('A3 what is the code?')
      expect(JSON.stringify(await a1.ipc.sessions.list('A1'))).not.toContain('A2-to-A3')
    } finally {
      await cleanup()
    }
  },
  25000,
)


test(
  'raw legacy A2A and bound metadata without optional fields stay compatible, and legacy title/purpose seeds a thread',
  async () => {
    const { a1, a2, net, cleanup } = await setupPair()
    try {
      const port = net.ports.get('a1')!
      const remote = createClient(async function* (body, signal) {
        const reply = await port.receive('a2', body, '1.0', signal)
        if (typeof reply === 'string') yield reply
        else yield* reply
      })
      // Legacy inbound with contextId matching the owner-session conversation key.
      const legacyContext = digest('a2a', 'a1', 'a2', 'desk')
      a1.provider.push(() => text('legacy reply'))
      const legacy = await remote.send({
        message: {
          messageId: 'legacy-1',
          role: 'ROLE_USER',
          contextId: legacyContext,
          parts: [{ text: 'legacy hello' }],
          metadata: { sessionTitle: 'Legacy', purpose: 'Legacy goal' },
        },
      })
      expect(legacy.task!.status.state).toBe('TASK_STATE_WORKING')
      await waitFor(async () =>
        (await a1.ipc.sessions.list('A1')).some((row) => row.kind === 'a2a' && row.goal === 'Legacy goal'),
      )
      const legacySession = (await a1.ipc.sessions.list('A1')).find((row) => row.kind === 'a2a')!
      expect(legacySession).toMatchObject({ title: 'Legacy', goal: 'Legacy goal' })

      // Bound metadata missing title/purpose/origin/report/depth/chain falls back safely and creates a projection.
      a1.provider.push(() => text('bound raw reply'))
      const bound = await remote.send({
        message: {
          messageId: 'bound-1',
          role: 'ROLE_USER',
          contextId: 'bound-ctx',
          parts: [{ text: 'raw bound question' }],
          metadata: { parent_session_id: 's-raw', thread_id: 'thread:raw' },
        },
      })
      expect(bound.task!.status.state).toBe('TASK_STATE_WORKING')
      await waitFor(async () =>
        (await a1.ipc.sessions.list('A1')).some((row) => row.thread_id === 'thread:raw'),
      )
      await waitFor(async () =>
        (await a1.ipc.sessions.read('A1', (await a1.ipc.sessions.list('A1')).find((row) => row.thread_id === 'thread:raw')!.id)).some((m) => m.text === 'bound raw reply'),
      )
      const projection = (await a1.ipc.sessions.list('A1')).find(
        (row) => row.parent_session_id === 's-raw' && row.thread_id === 'thread:raw',
      )!
      expect(projection).toMatchObject({ kind: 'a2a', title: 'raw bound question' })
      expect(projection.goal).toBeUndefined()
      expect(await a1.ipc.sessions.threads('A1', projection.id)).toEqual([
        expect.objectContaining({
          thread_id: 'thread:raw',
          title: 'raw bound question',
          purpose: 'raw bound question',
          origin_being: 'a2',
          report_to: 's-raw',
          depth: 1,
          chain: ['a2'],
        }),
      ])
      expect(await a1.ipc.sessions.read('A1', projection.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'a2', role: 'user', text: 'raw bound question', visibility: 'thread' }),
          expect.objectContaining({ senderId: 'A1', role: 'assistant', text: 'bound raw reply', visibility: 'thread' }),
        ]),
      )

      // Owner contact.send with empty title/purpose reuses the legacy conversation title/purpose.
      a2.provider.push(() => text('A2 got legacy thread'))
      a1.provider.push(
        () => tool('contact_send', { to: 'a2', text: 'continue legacy', title: '', purpose: '' }),
        () => text('owner sent'),
      )
      const owner = await sendOwner(a1, 'desk', 'owner-legacy', 'owner starts')
      expect(owner).toMatchObject({ type: 'done', output: 'owner sent' })
      const threads = await a1.ipc.sessions.threads('A1', 'desk')
      expect(threads).toEqual([
        expect.objectContaining({ title: 'Legacy', purpose: 'Legacy goal', depth: 1, chain: ['A1'] }),
      ])
      const outbound = (await a1.ipc.sessions.read('A1', 'desk', { view: 'all' })).find(
        (m) => m.thread_id === threads[0]!.thread_id && m.from === 'A1',
      )
      expect(outbound?.text).toBe('continue legacy')
    } finally {
      await cleanup()
    }
  },
  20000,
)

test(
  'thread wake arriving while the Being is busy stays pending and does not wake after the thread is closed',
  async () => {
    const { a1, a2, cleanup } = await setupPair({
      env: { FRIDAY_BEING_LATE_POLL_MS: '5', FRIDAY_BEING_REPLY_WAIT_MS: '30' },
    })
    try {
      let releaseA!: () => void
      let releaseB!: () => void
      const gateA = new Promise<void>((resolve) => (releaseA = resolve))
      const gateB = new Promise<void>((resolve) => (releaseB = resolve))
      a2.provider.push(
        async () => {
          await gateA
          return text('late A')
        },
        async () => {
          await gateB
          return text('late B')
        },
      )
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'question A',
            title: 'Thread A',
            purpose: 'Thread A outcome to report back',
          }),
        () => text('sent A'),
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'question B',
            title: 'Thread B',
            purpose: 'Thread B outcome to report back',
          }),
        () => text('sent B'),
      )
      expect(await sendOwner(a1, 'desk', 'owner-1', 'start A')).toMatchObject({ type: 'done', output: 'sent A' })
      expect(await sendOwner(a1, 'desk2', 'owner-2', 'start B')).toMatchObject({ type: 'done', output: 'sent B' })
      await waitFor(() => a2.provider.calls.length >= 1)
      const threadA = (await a1.ipc.sessions.threads('A1', 'desk')).find((t) => t.title === 'Thread A')!
      const threadB = (await a1.ipc.sessions.threads('A1', 'desk2')).find((t) => t.title === 'Thread B')!
      expect(threadA).toBeDefined()
      expect(threadB).toBeDefined()

      let releaseBusy!: () => void
      const gateBusy = new Promise<void>((resolve) => (releaseBusy = resolve))
      a1.provider.push(async () => {
        await gateBusy
        return text('busy done')
      })
      const busy = sendOwner(a1, 'desk', 'owner-3', 'busy owner turn')
      await waitFor(async () =>
        (await a1.ipc.sessions.list('A1')).some((row) => row.id === 'desk' && row.status === 'running'),
      )
      releaseA()
      await waitFor(async () =>
        (await a1.ipc.sessions.read('A1', 'desk', { view: 'thread', threadId: threadA.thread_id })).some(
          (m) => m.text === 'late A',
        ),
      )
      await waitFor(() => a2.provider.calls.length >= 2)
      releaseB()
      await waitFor(async () =>
        (await a1.ipc.sessions.read('A1', 'desk2', { view: 'thread', threadId: threadB.thread_id })).some(
          (m) => m.text === 'late B',
        ),
      )
      await wait(40)
      await a1.ipc.sessions.closeThread('A1', 'desk', threadA.thread_id)
      await a1.ipc.sessions.closeThread('A1', 'desk2', threadB.thread_id)
      const callsBefore = a1.provider.calls.length
      releaseBusy()
      expect(await busy).toMatchObject({ type: 'done', output: 'busy done' })
      await wait(80)
      expect(a1.provider.calls.length).toBe(callsBefore)
      expect(
        (await a1.ipc.sessions.read('A1', 'desk', { view: 'thread', threadId: threadA.thread_id })).some(
          (m) => m.text === 'late A',
        ),
      ).toBe(true)
      expect(
        (await a1.ipc.sessions.read('A1', 'desk2', { view: 'thread', threadId: threadB.thread_id })).some(
          (m) => m.text === 'late B',
        ),
      ).toBe(true)
      expect(JSON.stringify(await a1.ipc.sessions.read('A1', 'desk'))).not.toContain('late A')
      expect(JSON.stringify(await a1.ipc.sessions.read('A1', 'desk2'))).not.toContain('late B')
    } finally {
      await cleanup()
    }
  },
  20000,
)


test(
  'a1 creates, lists and reuses only its own projections; a2 projections stay isolated and replies route to S1',
  async () => {
    const { a1, a2, cleanup } = await setupPair({
      noBody: false,
      env: { FRIDAY_BEING_LATE_POLL_MS: '5', FRIDAY_BEING_REPLY_WAIT_MS: '500' },
    })
    try {
      // A2 has its own owner session with private history; projections must not see it.
      a2.provider.push(() => text('a2 private answer'))
      expect(await sendOwner(a2, 'desk2', 'a2-owner-1', 'a2 private owner history')).toMatchObject({
        type: 'done',
        output: 'a2 private answer',
      })
      let a2Body1: any
      a2.provider.push((body) => {
        a2Body1 = body
        return text('A2 reply 1')
      })
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'A1 public request 1',
            title: 'Reuse',
            purpose: 'Create projection and report back',
          }),
        () => text('a1 sent 1'),
      )
      const first = await sendOwner(a1, 's1', 'owner-1', 'S1 owner secret context')
      expect(first).toMatchObject({ type: 'done', output: 'a1 sent 1' })
      await waitFor(() => a2Body1)
      expect(JSON.stringify(a2Body1)).toContain('A1 public request 1')
      expect(JSON.stringify(a2Body1)).toContain('Create projection and report back')
      expect(JSON.stringify(a2Body1)).not.toContain('a2 private owner history')
      expect(JSON.stringify(a2Body1)).not.toContain('a2 private answer')
      expect(JSON.stringify(a2Body1)).not.toContain('S1 owner secret context')

      // A2 gets a new projection session containing only thread messages.
      const a2Sessions = await a2.ipc.sessions.list('A2')
      expect(a2Sessions).toHaveLength(2)
      const p12 = a2Sessions.find((row) => row.kind === 'a2a')!
      expect(p12).toMatchObject({ title: 'Reuse', parent_session_id: 's1' })
      const p12Messages = await a2.ipc.sessions.read('A2', p12.id)
      expect(p12Messages).toEqual([
        expect.objectContaining({ senderId: 'a1', role: 'user', text: 'A1 public request 1', visibility: 'thread', from: 'a1' }),
        expect.objectContaining({ senderId: 'A2', role: 'assistant', text: 'A2 reply 1', visibility: 'thread', from: 'A2' }),
      ])
      const p12Thread = (await a2.ipc.sessions.threads('A2', p12.id))[0]!
      expect(p12Thread).toMatchObject({
        title: 'Reuse',
        purpose: 'Create projection and report back',
        origin_session_id: 's1',
        origin_being: 'A1',
        report_to: 's1',
      })

      // A1 stays in S1: owner view filters thread messages, thread view has the exchange.
      expect((await a1.ipc.sessions.list('A1')).map((row) => row.id)).toEqual(['s1'])
      const a1Owner = await a1.ipc.sessions.read('A1', 's1')
      expect(JSON.stringify(a1Owner)).not.toContain('A2 reply 1')
      const a1Thread = await a1.ipc.sessions.read('A1', 's1', { view: 'thread', threadId: p12Thread.thread_id })
      expect(a1Thread).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'A1', role: 'assistant', text: 'A1 public request 1', visibility: 'thread' }),
          expect.objectContaining({ senderId: 'a2', role: 'user', text: 'A2 reply 1', visibility: 'thread', from: 'a2' }),
        ]),
      )
      let a1NextBody: any
      a1.provider.push((body) => {
        a1NextBody = body
        return text('a1 next')
      })
      expect(await sendOwner(a1, 's1', 'owner-2', 'next owner message')).toMatchObject({ type: 'done', output: 'a1 next' })
      expect(JSON.stringify(a1NextBody)).toContain('A2 reply 1')
      expect(JSON.stringify(a1NextBody)).toContain('S1 owner secret context')

      // contact.sessions lists only projections created by A1, with reusable ids and metadata.
      let listed: any
      a1.provider.push(
        () => tool('contact_sessions', { to: 'a2' }),
        (body) => {
          listed = JSON.parse(body.messages.at(-1).content)
          return text('listed')
        },
      )
      expect(await sendOwner(a1, 's1', 'owner-list', 'list projections')).toMatchObject({ type: 'done', output: 'listed' })
      expect(listed).toEqual({
        ok: true,
        sessions: [
          expect.objectContaining({
            projection_id: p12.id,
            thread_id: p12Thread.thread_id,
            title: 'Reuse',
            purpose: 'Create projection and report back',
            last_message: expect.any(String),
            status: expect.any(String),
            origin_session_id: 's1',
          }),
        ],
      })
      const projectionId = listed.sessions[0].projection_id

      // Reusing projection_id does not create a new A2 session; A2 context keeps its own thread history.
      let a2Body2: any
      a2.provider.push((body) => {
        a2Body2 = body
        return text('A2 reply 2')
      })
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'A1 reuse via projection',
            title: '',
            purpose: '',
            projection_id: projectionId,
          }),
        () => text('a1 sent reuse'),
      )
      expect(await sendOwner(a1, 's1', 'owner-3', 'reuse projection')).toMatchObject({
        type: 'done',
        output: 'a1 sent reuse',
      })
      await waitFor(() => a2Body2)
      expect(JSON.stringify(a2Body2)).toContain('A1 public request 1')
      expect(JSON.stringify(a2Body2)).toContain('A1 reuse via projection')
      expect(JSON.stringify(a2Body2)).not.toContain('a2 private owner history')
      expect(await a2.ipc.sessions.list('A2')).toHaveLength(2)
      expect((await a2.ipc.sessions.read('A2', p12.id)).map((m) => m.text)).toEqual([
        'A1 public request 1',
        'A2 reply 1',
        'A1 reuse via projection',
        'A2 reply 2',
      ])

      // Reusing a random id or A2's owner session is rejected with NOT_FOUND.
      let badRandom: any
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'bad',
            title: 'Bad',
            purpose: 'Should be rejected',
            projection_id: 'not-mine',
          }),
        (body) => {
          badRandom = JSON.parse(body.messages.at(-1).content)
          return text('bad rejected')
        },
      )
      expect(await sendOwner(a1, 's1', 'owner-bad1', 'bad projection')).toMatchObject({ type: 'done', output: 'bad rejected' })
      expect(badRandom).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', field: 'projection_id' } })
      let badOwner: any
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'bad owner',
            title: 'Bad',
            purpose: 'Should be rejected',
            projection_id: 'desk2',
          }),
        (body) => {
          badOwner = JSON.parse(body.messages.at(-1).content)
          return text('bad owner rejected')
        },
      )
      expect(await sendOwner(a1, 's1', 'owner-bad2', 'bad owner session')).toMatchObject({
        type: 'done',
        output: 'bad owner rejected',
      })
      expect(badOwner).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', field: 'projection_id' } })
      expect(await a2.ipc.sessions.list('A2')).toHaveLength(2)

      // A new thread without projection_id creates a second isolated projection on A2.
      let a2Body3: any
      a2.provider.push((body) => {
        a2Body3 = body
        return text('A2 reply 3')
      })
      a1.provider.push(
        () =>
          tool('contact_send', {
            to: 'a2',
            text: 'Second thread request',
            title: 'Second',
            purpose: 'Second projection and report back',
          }),
        () => text('a1 sent 2'),
      )
      expect(await sendOwner(a1, 's1', 'owner-4', 'second projection')).toMatchObject({
        type: 'done',
        output: 'a1 sent 2',
      })
      await waitFor(() => a2Body3)
      expect(JSON.stringify(a2Body3)).toContain('Second thread request')
      expect(JSON.stringify(a2Body3)).not.toContain('A1 public request 1')
      expect(JSON.stringify(a2Body3)).not.toContain('A1 reuse via projection')
      const a2AfterSecond = await a2.ipc.sessions.list('A2')
      expect(a2AfterSecond).toHaveLength(3)
      const p12b = a2AfterSecond.find((row) => row.title === 'Second')!
      expect(p12b.id).not.toBe(p12.id)
      expect((await a2.ipc.sessions.read('A2', p12b.id)).map((m) => m.text)).toEqual([
        'Second thread request',
        'A2 reply 3',
      ])
      const a1Threads = await a1.ipc.sessions.threads('A1', 's1')
      expect(a1Threads).toHaveLength(2)
      const a1OwnerFinal = await a1.ipc.sessions.read('A1', 's1')
      expect(JSON.stringify(a1OwnerFinal)).not.toContain('A2 reply 3')
      expect(JSON.stringify(a1OwnerFinal)).not.toContain('Second thread request')
      expect(await a1.ipc.sessions.read('A1', 's1', { view: 'thread', threadId: a1Threads.find((t) => t.title === 'Second')!.thread_id })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ senderId: 'A1', text: 'Second thread request', visibility: 'thread' }),
          expect.objectContaining({ senderId: 'a2', text: 'A2 reply 3', visibility: 'thread' }),
        ]),
      )
    } finally {
      await cleanup()
    }
  },
  20000,
)
