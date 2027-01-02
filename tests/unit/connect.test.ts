import { afterEach, expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@kinyo/harness/a2a'
import {
  clearModelProfile,
  openLibrary,
  saveModelProfile,
  type Channel,
  type ChannelPort,
  type ConnectOptions,
  type Event,
  type Person,
} from '../../packages/being/src/client.js'

const identity = { name: 'River', gender: '', persona: '' }
const model = { baseURL: 'https://model.example/v1', apiKey: 'k', model: 'm' }
const never = new AbortController().signal
const clean: (() => unknown)[] = []
afterEach(async () => {
  while (clean.length) await clean.pop()!()
})
const boss: Person = { id: 'boss', name: 'Boss', kind: 'human', channel: 'wire', owner: true }
const bob: Person = { id: 'bob', name: 'Bob', kind: 'agent', channel: 'wire' }

type Call = { name: string; args: object }
const text = (content: string) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { completion_tokens: 1, prompt_tokens: 4 },
  })
const tool = ({ name, args }: Call) =>
  Response.json({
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
    usage: { completion_tokens: 1, prompt_tokens: 4 },
  })
const read = () => tool({ name: 'fs_read', args: { path: 'plan.txt' } })
const write = () => tool({ name: 'fs_write', args: { path: 'out.txt', content: 'x' } })

function setup(env: NodeJS.ProcessEnv = {}, defaults = false, sharedLane?: { tail: Promise<unknown> }) {
  const root = mkdtempSync(join(tmpdir(), 'being-connect-'))
  clean.push(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'plan.txt'), 'the plan')
  const library = openLibrary(root, env, cwd, sharedLane, undefined, null)
  const transport = vi.fn<typeof fetch>()
  if (defaults) saveModelProfile(root, model)
  const being = defaults
    ? library.open(identity, undefined, undefined, transport)
    : library.open(identity, { ...model, transport, stream: false })
  clean.push(async () => {
    await being.drain()
    library.close()
  })
  let port!: ChannelPort
  const calls: string[] = []
  const authorize = vi.fn(async (_: string, { challenge }: { challenge: string }) => {
    return 'boss:' + challenge
  })
  const stop = vi.fn()
  const channel: Channel = {
    name: 'wire',
    endToEnd: true,
    start(own) {
      port = own
      return stop
    },
    async *call(_, body) {
      calls.push(body)
      const { id } = JSON.parse(body)
      const task = {
        id: 't',
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: 'a', parts: [{ text: 'hello from bob' }] }],
      }
      yield JSON.stringify({ jsonrpc: '2.0', id, result: { task } })
    },
    authorize,
  }
  const options: ConnectOptions = {
    self: 'river',
    owner: 'boss',
    contacts: () => [boss, bob],
    channels: [channel],
    sign: (challenge) => 'river:' + challenge,
    verify: (id, challenge, signature) => signature === id + ':' + challenge,
  }
  async function hear(
    from: string,
    content: string,
    extra: { contextId?: string; metadata?: Record<string, unknown> } = {},
  ) {
    const client = createClient(async function* (body) {
      const reply = await port.receive(from, body, '1.0')
      yield reply as string
    })
    const parts = [{ text: content }]
    const { task } = await client.send({
      message: { messageId: crypto.randomUUID(), role: 'ROLE_USER', parts, ...extra },
    })
    let current = task!
    const settled = (state: string) =>
      ['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED', 'INPUT_REQUIRED', 'AUTH_REQUIRED'].includes(
        state.slice('TASK_STATE_'.length),
      )
    while (!settled(current.status.state)) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      current = await client.get(current.id)
    }
    const [artifact] = current.artifacts ?? []
    const failure = (current.status.message?.parts?.[0] as { text?: string } | undefined)?.text
    return {
      state: current.status.state,
      text: artifact ? (artifact.parts[0] as any).text : failure,
    }
  }
  return { root, library, being, transport, options, authorize, stop, hear, cwd, calls, port: () => port }
}
const seen = (transport: ReturnType<typeof setup>['transport'], index: number) =>
  String(transport.mock.calls[index]![1]!.body)

test('a contact talks to the same native Being under its own name', async () => {
  const { being, transport, options, hear } = setup()
  await being.connect(options)
  transport.mockResolvedValueOnce(text('hi Bob'))
  expect(await hear('bob', 'hello')).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'hi Bob' })
  expect(seen(transport, 0)).toContain('Bob')
  expect(seen(transport, 0)).toMatch(/contact_send|memory_read/)
  expect(being.busy()).toBe(false)
})

test('a shared Body asks its owner even for a plain read by a contact', async () => {
  const { being, transport, options, hear, authorize, cwd } = setup()
  await being.connect(options)
  transport.mockResolvedValueOnce(read()).mockResolvedValueOnce(text('done'))
  expect((await hear('bob', 'read the plan')).text).toBe('done')
  expect(authorize).toHaveBeenCalledOnce()
  expect(authorize.mock.calls[0]![0]).toBe('boss')
  expect(JSON.parse(authorize.mock.calls[0]![1].challenge).action.args.path).toBe('plan.txt')
  expect(seen(transport, 1)).toContain('the plan')

  authorize.mockResolvedValueOnce('bob:forged')
  transport.mockResolvedValueOnce(write())
  expect((await hear('bob', 'write it')).state).toBe('TASK_STATE_FAILED')
  expect(existsSync(join(cwd, 'out.txt'))).toBe(false)
})

test("the Being's own Body needs no consent from anyone", async () => {
  const { library, being, transport, options, hear, authorize, cwd } = setup()
  library.bodies.transfer('River', 'private')
  await being.connect(options)
  transport.mockResolvedValueOnce(write()).mockResolvedValueOnce(text('saved'))
  expect((await hear('bob', 'write')).text).toBe('saved')
  expect(existsSync(join(cwd, 'out.txt'))).toBe(true)
  expect(authorize).not.toHaveBeenCalled()
})

test('without an owner or a Body a contact can only talk', async () => {
  const lonely = setup()
  await lonely.being.connect({ ...lonely.options, owner: undefined })
  lonely.transport.mockResolvedValueOnce(read())
  expect((await lonely.hear('bob', 'read')).state).toBe('TASK_STATE_FAILED')
  expect(lonely.authorize).not.toHaveBeenCalled()

  const bare = setup({ FRIDAY_BEING_BODY: 'none' })
  await bare.being.connect(bare.options)
  bare.transport.mockResolvedValueOnce(text('ok'))
  expect((await bare.hear('bob', 'hi')).text).toBe('ok')
  expect(seen(bare.transport, 0)).not.toContain('fs_read')
})

test('the owner reaches contacts from the desktop after an approval', async () => {
  const { being, transport, options } = setup({ FRIDAY_BEING_BODY: 'none' })
  expect(being.tools).not.toContain('contact.send')
  await being.connect(options)
  expect(being.tools).toEqual(expect.arrayContaining(['contact.list', 'contact.send']))
  transport
    .mockResolvedValueOnce(tool({ name: 'contact_send', args: { to: 'bob', text: 'hi', title: 'Hi', purpose: 'Achieve the thread goal and report the result' } }))
    .mockResolvedValueOnce(text('Bob says hello'))
  const reply = await being.send(
    's',
    'greet bob',
    (event) => {
      if (event.type === 'approval') being.approve('s', event.id, true)
    },
    never,
  )
  expect(reply).toMatchObject({ type: 'done', output: 'Bob says hello' })
  expect(seen(transport, 1)).toContain('hello from bob')
})

test('the owner sees who gets a message and who else can read it', async () => {
  const { being, transport, options } = setup({ FRIDAY_BEING_BODY: 'none' })
  const web: Channel = { ...options.channels[0]!, name: 'web', endToEnd: false }
  const eve: Person = { id: 'eve', name: 'Eve', kind: 'agent', channel: 'web', plaintext: true }
  const contacts = () => [boss, bob, eve]
  await being.connect({ ...options, contacts, channels: [...options.channels, web] })
  const notes: unknown[] = []
  for (const to of ['bob', 'eve', 'nobody']) {
    transport.mockResolvedValueOnce(tool({ name: 'contact_send', args: { to, text: 'hi', title: 'Hi', purpose: 'Achieve the thread goal and report the result' } }))
    const emit = (event: Event) => {
      if (event.type !== 'approval') return
      notes.push(event.note)
      being.approve('s', event.id, false)
    }
    await being.send('s', 'greet ' + to, emit, never)
  }
  expect(notes).toEqual([
    'To Bob. End-to-end encrypted.',
    'To Eve. The operator of this agent can read it.',
    undefined,
  ])
})

test('only a message that may have been sent rules out another try', async () => {
  const { being, transport, options } = setup({ FRIDAY_BEING_BODY: 'none' })
  await being.connect(options)
  for (const [name, args, retry] of [
    ['contact_list', {}, true],
    ['contact_check', { to: 'bob', task: 't' }, true],
    ['contact_send', { to: 'bob', text: 'hi', title: 'Hi', purpose: 'Achieve the thread goal and report the result' }, undefined],
  ] as const) {
    transport.mockResolvedValueOnce(tool({ name, args })).mockRejectedValueOnce(Error('offline'))
    const allow = (event: Event) => {
      if (event.type === 'approval') being.approve('s', event.id, true)
    }
    const reply = await being.send('s', name, allow, never)
    expect(reply, name).toMatchObject({ type: 'error', code: 'PROVIDER_NETWORK' })
    expect((reply as { retry?: true }).retry, name).toBe(retry)
  }
})

test('the owner and a contact take turns instead of failing', async () => {
  const { being, transport, options, hear } = setup()
  await being.connect(options)
  let answer!: (response: Response) => void
  transport
    .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    .mockResolvedValueOnce(text('second'))
  const guest = hear('bob', 'one')
  await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce())
  // A contact never makes the desktop report a busy Being.
  expect(being.busy()).toBe(false)
  const own = being.send('s', 'two', () => {}, never)
  expect(being.busy()).toBe(true)
  expect(await being.send('s2', 'three', () => {}, never)).toMatchObject({
    code: 'BUSY',
    retry: true,
  })
  expect(transport).toHaveBeenCalledOnce()
  answer(text('first'))
  expect((await guest).text).toBe('first')
  expect(await own).toMatchObject({ output: 'second' })
  expect(being.busy()).toBe(false)
})

test('an interrupted model call for a contact is held like any other', async () => {
  const { being, transport, options, hear } = setup()
  await being.connect(options)
  transport.mockResolvedValueOnce(new Response('private', { status: 503 }))
  expect(await hear('bob', 'hi')).toEqual({ state: 'TASK_STATE_FAILED', text: 'FAILED: INTERNAL' })
  expect(being.busy()).toBe(false)
  expect(being.inspect('x').balance.pending).toBeNull()
})

test('a connection needs a provider, exists once and ends with the Being', async () => {
  const { library, being, transport, options, hear, stop, port } = setup()
  await expect(library.open(identity).connect(options)).rejects.toThrow('MISSING_PROVIDER')
  const social = await being.connect(options)
  await expect(being.connect(options)).rejects.toThrow('CONNECTED')
  expect(social.uncertain()).toEqual([])
  await social.close()
  expect(stop).toHaveBeenCalledOnce()
  expect(being.tools).not.toContain('contact.send')
  await being.connect(options)
  transport.mockResolvedValueOnce(text('back'))
  expect((await hear('bob', 'hi')).text).toBe('back')
  await being.drain()
  await expect(port().receive('bob', '{}', '1.0')).rejects.toThrow('CLOSED')
})

test('a channel that cannot start leaves the Being unconnected', async () => {
  const { being, options } = setup()
  const [channel] = options.channels
  const broken: Channel = {
    ...channel!,
    start: () => {
      throw Error('OFFLINE')
    },
  }
  await expect(being.connect({ ...options, channels: [broken] })).rejects.toThrow('OFFLINE')
  await being.connect(options)
})

test('another borrower gets a signature from the Being only after its owner agreed', async () => {
  const { being, options, authorize, port } = setup()
  await being.connect(options)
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
  const ask = () => port().authorize('bob', { challenge, path: ['bob'] })
  expect(await ask()).toBe('river:' + challenge)
  expect(authorize).toHaveBeenCalledExactlyOnceWith(
    'boss',
    { challenge, path: ['bob', 'river'] },
    expect.any(AbortSignal),
  )
  authorize.mockResolvedValueOnce('bob:' + challenge)
  expect(await ask()).toBeUndefined()
})

test('a refused turn does not block the turns after it', async () => {
  const { being, transport } = setup()
  await expect(being.send('s', 'x'.repeat(4097), () => {}, never)).rejects.toThrow('INVALID_INPUT')
  expect(being.busy()).toBe(false)
  transport.mockResolvedValueOnce(text('fine'))
  expect(await being.send('s', 'hi', () => {}, never)).toMatchObject({ output: 'fine' })
})

import { listenRuntime, runtimeClient } from '../../packages/being/src/client.js'
test('a runtime turn uses the connected Being channel without giving the service its signing key', async () => {
  const { being, options, transport, cwd } = setup()
  await being.connect(options)
  const server = await listenRuntime(join(cwd, '..'), {}, transport)
  const runtime = runtimeClient(join(cwd, '..'))
  const task = { name: identity.name, id: 'task', session: 'one' }
  const events: Event[] = []
  try {
    transport
      .mockResolvedValueOnce(tool({ name: 'contact_send', args: { to: 'bob', text: 'hi', title: 'Hi', purpose: 'Achieve the thread goal and report the result' } }))
      .mockResolvedValueOnce(text('answered'))
    const reply = await runtime.send(
      { ...task, cwd, model, identity, message: 'say hi' },
      (e) => {
        events.push(e)
        if (e.type === 'approval') void runtime.call({ op: 'approve', task, id: e.id, allow: true })
      },
      never,
      being.channel,
    )
    expect(seen(transport, 0)).toContain('contact_send')
    expect(reply).toMatchObject({ type: 'done', output: 'answered' })
    expect(seen(transport, 1)).toContain('hello from bob')
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'approval', note: expect.stringMatching(/Bob.*encrypted/) }),
    )
  } finally {
    await server.close()
  }
})

test('an authenticated peer has distinct conversation, delegation and disclosure rights', async () => {
  const { being, options, transport, hear, authorize } = setup()
  let scope: 'chat' | 'delegate' | 'results' = 'chat'
  await being.connect({ ...options, contacts: () => [boss, { ...bob, access: scope }] })
  transport.mockResolvedValueOnce(text('hello'))
  expect((await hear('bob', 'chat')).text).toBe('hello')
  expect(seen(transport, 0)).not.toContain('fs_read')
  scope = 'delegate'
  transport.mockResolvedValueOnce(read()).mockResolvedValueOnce(text('very secret'))
  expect((await hear('bob', 'do it')).text).toBe('Completed. Results are private.')
  expect(authorize).toHaveBeenCalledOnce()
  scope = 'results'
  transport.mockResolvedValueOnce(text('allowed'))
  expect((await hear('bob', 'show')).text).toBe('allowed')
  expect(seen(transport, 3)).not.toContain('very secret')
})
test('a grant can route to another Being and rejects an owner substituted at signing', async () => {
  const { being, options, transport, hear, authorize } = setup()
  const guardian: Person = { ...bob, id: 'guardian' }
  await being.connect({
    ...options,
    contacts: () => [boss, bob, guardian],
    bodyOwners: { local: 'guardian' },
  })
  transport.mockResolvedValueOnce(write())
  expect((await hear('bob', 'write')).state).toBe('TASK_STATE_FAILED')
  expect(authorize.mock.calls[0]![0]).toBe('guardian')
  authorize.mockImplementationOnce(async (_, q) => 'guardian:' + q.challenge)
  transport.mockResolvedValueOnce(read()).mockResolvedValueOnce(text('done'))
  expect((await hear('bob', 'read')).text).toBe('done')
})

test('two simultaneous Body grants route only the chosen one to its bound owner', async () => {
  const { library, being, transport, options, hear, authorize } = setup({
    FRIDAY_BODY_URL: 'https://worker.invalid',
  })
  library.bodies.transfer('River', 'borrowed', 1, 'remote')
  await being.connect({ ...options, bodyOwners: { remote: 'bob' } })
  transport
    .mockResolvedValueOnce(tool({ name: 'fs_read', args: { body: 'local', path: 'plan.txt' } }))
    .mockResolvedValueOnce(text('ok'))
  expect((await hear('bob', 'read locally')).text).toBe('ok')
  expect(authorize.mock.calls[0]![0]).toBe('boss')
})

test('owner sessions through a mailbox receive the attached plugin tools while peers do not', async () => {
  const { being, transport, options, hear } = setup()
  const execute = vi.fn(() => 'private fixture')
  const load = vi.fn(() => [
    {
      name: 'fixture',
      version: '1',
      tools: [{ name: 'fixture.read', fields: [], write: false, approval: false, execute }],
    },
  ])
  await being.connect({ ...options, ownerTools: load })
  transport.mockResolvedValueOnce(text('peer'))
  expect((await hear('bob', 'hello')).text).toBe('peer')
  expect(load).not.toHaveBeenCalled()
  expect(seen(transport, 0)).not.toContain('fixture_read')
  transport
    .mockResolvedValueOnce(tool({ name: 'fixture_read', args: {} }))
    .mockResolvedValueOnce(text('owner'))
  expect((await hear('boss', 'hello')).text).toBe('owner')
  expect(execute).toHaveBeenCalledOnce()
  expect(seen(transport, 2)).toContain('private fixture')
})

test('the host may allow encrypted reports to a direct report without an approval event', async () => {
  const { being, transport, options } = setup()
  await being.connect({
    ...options,
    directSend: (id) => id === 'bob',
    outbound: (to) => (to === 'wire:bob' ? bob : undefined),
  })
  transport
    .mockResolvedValueOnce(tool({ name: 'contact_send', args: { to: 'wire:bob', text: 'hello', title: 'Hi', purpose: 'Achieve the thread goal and report the result' } }))
    .mockResolvedValueOnce(text('sent'))
  const events: Event[] = []
  const allow = AbortSignal.timeout(1000)
  expect(await being.send('direct', 'greet Bob', (e) => events.push(e), allow)).toMatchObject({
    type: 'done',
    output: 'sent',
  })
  expect(events.map(({ type }) => type)).toContain('result')
  expect(events.map(({ type }) => type)).not.toContain('approval')
  expect(seen(transport, 1)).toContain('hello from bob')
})

test('a guest turn resolves the default model per turn and fails when it is removed', async () => {
  const { root, being, transport, options, hear } = setup({}, true)
  await being.connect(options)
  transport.mockResolvedValueOnce(text('first'))
  expect(await hear('bob', 'hello')).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'first' })
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body)).model).toBe('m')
  saveModelProfile(root, { ...model, model: 'next' })
  transport.mockResolvedValueOnce(text('second'))
  expect(await hear('bob', 'again')).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'second' })
  expect(JSON.parse(String(transport.mock.calls[1]![1]!.body)).model).toBe('next')
  clearModelProfile(root)
  expect((await hear('bob', 'gone')).state).toBe('TASK_STATE_FAILED')
  expect(transport).toHaveBeenCalledTimes(2)
})


test('A2A message metadata names the session and survives later messages', async () => {
  const { being, transport, options, hear } = setup({ FRIDAY_BEING_BODY: 'none' })
  await being.connect(options)
  transport.mockResolvedValueOnce(text('first')).mockResolvedValueOnce(text('second'))
  expect(
    await hear('bob', 'hello', {
      contextId: 'ctx-title',
      metadata: { sessionTitle: 'Project X' },
    }),
  ).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'first' })
  expect(being.sessions.list()).toHaveLength(1)
  expect(being.sessions.list()[0]).toMatchObject({
    kind: 'a2a',
    title: 'Project X',
    lastMessage: 'first',
  })
  expect(await hear('bob', 'again', { contextId: 'ctx-title' })).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'second',
  })
  expect(being.sessions.list()).toHaveLength(1)
  expect(being.sessions.list()[0]!.title).toBe('Project X')
})


test('A2A messages reuse the local renamed title or the existing conversation title', async () => {
  const { being, transport, options, calls } = setup({ FRIDAY_BEING_BODY: 'none' })
  await being.connect(options)
  const allow = (event: Event) => {
    if (event.type === 'approval') being.approve('s', event.id, true)
  }
  transport
    .mockResolvedValueOnce(
      tool({ name: 'contact_send', args: { to: 'bob', text: 'hello there', title: 'Trip', purpose: 'Achieve the thread goal and report the result' } }),
    )
    .mockResolvedValueOnce(text('sent'))
  await being.send('s', 'greet bob', allow, never)
  expect(JSON.parse(calls.at(-1)!).params.message.metadata).toMatchObject({
    sessionTitle: 'Trip',
    purpose: 'Achieve the thread goal and report the result',
  })
  being.sessions.rename('s', 'Renamed')
  transport
    .mockResolvedValueOnce(
      tool({ name: 'contact_send', args: { to: 'bob', text: 'again', title: '', purpose: 'Achieve the thread goal and report the result' } }),
    )
    .mockResolvedValueOnce(text('sent'))
  await being.send('s', 'again', allow, never)
  expect(JSON.parse(calls.at(-1)!).params.message.metadata).toMatchObject({
    sessionTitle: 'Trip',
    purpose: 'Achieve the thread goal and report the result',
  })
  being.sessions.rename('s', 'Owner')
  transport
    .mockResolvedValueOnce(
      tool({ name: 'contact_send', args: { to: 'bob', text: 'reuse', title: '', purpose: 'Achieve the thread goal and report the result' } }),
    )
    .mockResolvedValueOnce(text('sent'))
  await being.send('s', 'reuse', allow, never)
  expect(JSON.parse(calls.at(-1)!).params.message.metadata).toMatchObject({
    sessionTitle: 'Trip',
    purpose: 'Achieve the thread goal and report the result',
  })
})

test('a new A2A conversation without a title is refused', async () => {
  const { being, transport, options, calls } = setup({ FRIDAY_BEING_BODY: 'none' })
  await being.connect(options)
  const allow = (event: Event) => {
    if (event.type === 'approval') being.approve('s', event.id, true)
  }
  transport
    .mockResolvedValueOnce(
      tool({ name: 'contact_send', args: { to: 'bob', text: 'first sentence', title: '', purpose: 'Achieve the thread goal and report the result' } }),
    )
    .mockResolvedValueOnce(text('no title'))
  const reply = await being.send('s', 'greet bob', allow, never)
  expect(reply).toMatchObject({ type: 'done', output: 'no title' })
  expect(calls).toEqual([])
})


test('A2A turn timeout publishes explicit error and releases guest', async () => {
  const { being, transport, options, hear } = setup({ FRIDAY_BEING_A2A_TIMEOUT_MS: '20' }, true)
  await being.connect(options)
  transport.mockImplementationOnce(
    (_url, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        )
      }),
  )
  expect(await hear('bob', 'hang')).toEqual({
    state: 'TASK_STATE_FAILED',
    text: 'FAILED: A2A_TIMEOUT',
  })
  expect(being.receiving).toBe(false)
  await vi.waitFor(() => expect(being.busy()).toBe(false))
  transport.mockResolvedValueOnce(text('recovered'))
  expect(await hear('bob', 'again')).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'recovered' })
  expect(being.receiving).toBe(false)
})

test('A2A cancelled guest turn publishes explicit canceled state and releases guest', async () => {
  const { being, transport, options, hear } = setup({}, true)
  await being.connect(options)
  transport.mockImplementationOnce(() => new Promise<Response>(() => {}))
  const pending = hear('bob', 'cancel me')
  void pending.catch(() => {})
  await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce())
  expect(being.receiving).toBe(true)
  await being.drain()
  // drain closes social and aborts the guest turn; the task is canceled/failed explicitly.
  expect(being.receiving).toBe(false)
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(being.busy()).toBe(false)
})


test('A2A peer uses the same Being memo store with session isolation and the high-priority memo prompt', async () => {
  const { being, library, transport, options, hear } = setup({ FRIDAY_BEING_BODY: 'none' }, true)
  await being.connect(options)
  const ownerMemo = library.memo.add('River', { title: '主人任务', priority: 1, sessionId: 'owner-session' })
  const globalMemo = library.memo.add('River', { title: '全局任务', scope: 'being', priority: 2 })
  transport.mockResolvedValueOnce(text('hello'))
  expect(await hear('bob', 'hello', { contextId: 'ctx-peer' })).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'hello' })
  const peerSession = being.sessions.list()[0]!.id
  const peerMemo = library.memo.add('River', { title: '对端会话任务', sessionId: peerSession, priority: 3 })
  transport
    .mockResolvedValueOnce(
      tool({
        name: 'memo_add',
        args: {
          title: 'peer任务', notes: '', status: '', priority: '', due: '', tags: '', links: '', session_id: '',
        },
      }),
    )
    .mockResolvedValueOnce(text('peer saved'))
  expect(await hear('bob', '帮我记一下', { contextId: 'ctx-peer' })).toEqual({ state: 'TASK_STATE_COMPLETED', text: 'peer saved' })
  const peerMemos = library.memo.list('River', { session: peerSession, status: 'all' })
  expect(peerMemos.map((memo) => memo.title)).toEqual(expect.arrayContaining(['对端会话任务', 'peer任务']))
  expect(peerMemos.map((memo) => memo.title)).not.toContain('主人任务')
  expect(peerMemos.map((memo) => memo.title)).not.toContain('全局任务')
  expect(library.memo.list('River', { scope: 'being' }).map((memo) => memo.id)).toEqual([globalMemo.id])
  expect(library.memo.list('River', { session: 'owner-session' }).map((memo) => memo.id)).toEqual([ownerMemo.id])
  expect(library.memo.get('River', ownerMemo.id)?.title).toBe('主人任务')
  const peerBody = JSON.parse(String(transport.mock.calls[1]![1]!.body))
  const peerSystem = peerBody.messages.find((message: any) => message.role === 'system')
  expect(peerBody.messages[0].role).toBe('system')
  expect(peerSystem.content).toContain('MEMO POLICY (HIGH PRIORITY')
  expect(peerSystem.content).toContain('RAM')
  expect(peerSystem.content).toContain('硬盘')
  expect(peerSystem.content).toContain('对端会话任务')
  expect(peerSystem.content).toContain('全局任务')
  expect(peerSystem.content).not.toContain('主人任务')
  const peerNonSystem = JSON.stringify(peerBody.messages.filter((message: any) => message.role !== 'system'))
  expect(peerNonSystem).not.toContain('MEMO POLICY (HIGH PRIORITY')
  expect(peerNonSystem).not.toContain('主人任务')
  expect(peerNonSystem).not.toContain('对端会话任务')
  const peerRaw = JSON.stringify(peerBody)
  expect(peerRaw.indexOf('MEMO POLICY (HIGH PRIORITY')).toBeLessThan(peerRaw.indexOf('directory'))
  // The peer-created memo is stored under the same Being, bound to the peer session.
  expect(peerMemos.find((memo) => memo.title === 'peer任务')).toMatchObject({
    being: 'River', scope: 'session', session_id: peerSession,
  })
  void peerMemo
})

const localPeer: Person = {
  id: 'local-peer',
  name: 'Local Peer',
  kind: 'agent',
  channel: 'wire',
  access: 'chat',
  local: true,
}

test('same-owner local Being peers borrow the Body under the Being local policy', async () => {
  const { library, being, transport, options, hear, authorize } = setup()
  library.bodies.transfer('River', 'private')
  await being.connect({ ...options, contacts: () => [boss, localPeer] })
  transport.mockResolvedValueOnce(read()).mockResolvedValueOnce(text('read'))
  expect(await hear('local-peer', 'read the plan')).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'read',
  })
  for (const name of [
    'fs_read',
    'fs_write',
    'fs_edit',
    'fs_apply_patch',
    'fs_grep',
    'fs_glob',
    'fs_list',
    'sandbox_exec',
  ])
    expect(seen(transport, 0), name).toContain(name)
  expect(seen(transport, 1)).toContain('the plan')
  expect(authorize).not.toHaveBeenCalled()
})

test('local peers without an explicit policy, none policy or an expired lease get no Body', async () => {
  for (const policy of [undefined, 'none'] as const) {
    const { library, being, transport, options, hear } = setup()
    if (policy) library.bodies.transfer('River', policy)
    await being.connect({ ...options, contacts: () => [boss, localPeer] })
    transport.mockResolvedValueOnce(text('no tools'))
    expect(await hear('local-peer', 'hi')).toEqual({
      state: 'TASK_STATE_COMPLETED',
      text: 'no tools',
    })
    expect(seen(transport, 0)).not.toContain('fs_read')
    expect(seen(transport, 0)).not.toContain('sandbox_exec')
  }
  const { root, library, being, transport, options, hear } = setup()
  library.bodies.transfer('River', 'borrowed', 1)
  const file = join(
    root,
    '.friday',
    'local-body',
    createHash('sha256').update(JSON.stringify('River')).digest('hex') + '.json',
  )
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...saved, expiresAt: 1 }))
  await being.connect({ ...options, contacts: () => [boss, localPeer] })
  transport.mockResolvedValueOnce(text('expired'))
  expect(await hear('local-peer', 'hi')).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'expired',
  })
  expect(seen(transport, 0)).not.toContain('fs_read')
})

test('a revoked local policy removes Body tools on the next turn', async () => {
  const { library, being, transport, options, hear } = setup()
  library.bodies.transfer('River', 'private')
  await being.connect({ ...options, contacts: () => [boss, localPeer] })
  transport.mockResolvedValueOnce(read()).mockResolvedValueOnce(text('first'))
  expect((await hear('local-peer', 'read')).text).toBe('first')
  expect(seen(transport, 0)).toContain('fs_read')
  library.bodies.transfer('River', 'none')
  transport.mockResolvedValueOnce(text('second'))
  expect((await hear('local-peer', 'again')).text).toBe('second')
  expect(seen(transport, 2)).not.toContain('fs_read')
})

test('local peer Body policy is isolated per Being and never lent to remote chat contacts', async () => {
  const { root, library, being, transport, options, hear } = setup()
  library.bodies.transfer('River', 'private')
  await being.connect({ ...options, contacts: () => [boss, { ...bob, access: 'chat' }] })
  transport.mockResolvedValueOnce(text('remote'))
  expect((await hear('bob', 'hi')).text).toBe('remote')
  expect(seen(transport, 0)).not.toContain('fs_read')

  const novaTransport = vi.fn<typeof fetch>()
  const nova = library.open(
    { ...identity, name: 'Nova' },
    { ...model, transport: novaTransport, stream: false },
  )
  let novaPort!: ChannelPort
  const novaOptions: ConnectOptions = {
    ...options,
    self: 'nova',
    contacts: () => [boss, localPeer],
    channels: [
      {
        ...options.channels[0]!,
        start(own) {
          novaPort = own
          return () => {}
        },
      },
    ],
  }
  await nova.connect(novaOptions)
  const client = createClient(async function* (body) {
    const reply = await novaPort.receive('local-peer', body, '1.0')
    yield reply as string
  })
  novaTransport.mockResolvedValueOnce(text('isolated'))
  const { task } = await client.send({
    message: { messageId: 'nova-1', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
  })
  let current = task!
  while (current.status.state !== 'TASK_STATE_COMPLETED') {
    await new Promise((resolve) => setTimeout(resolve, 2))
    current = await client.get(current.id)
  }
  expect(String(novaTransport.mock.calls[0]![1]!.body)).not.toContain('fs_read')
  expect(existsSync(join(root, '.friday', 'local-body'))).toBe(true)
})


test('an invalid local policy never breaks a local peer turn', async () => {
  const { root, being, transport, options, hear } = setup()
  const dir = join(root, '.friday', 'local-body')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, createHash('sha256').update(JSON.stringify('River')).digest('hex') + '.json')
  writeFileSync(file, '{')
  await being.connect({ ...options, contacts: () => [boss, localPeer] })
  transport.mockResolvedValueOnce(text('still works'))
  expect(await hear('local-peer', 'hi')).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'still works',
  })
  expect(seen(transport, 0)).not.toContain('fs_read')
})

test('A2A timeout releases guest and pending budget even when the provider ignores abort', async () => {
  const { being, transport, options, hear } = setup({ FRIDAY_BEING_A2A_TIMEOUT_MS: '20' }, true)
  await being.connect(options)
  transport.mockImplementationOnce(() => new Promise<Response>(() => {}))
  expect(await hear('bob', 'hang forever')).toEqual({
    state: 'TASK_STATE_FAILED',
    text: 'FAILED: A2A_TIMEOUT',
  })
  expect(being.receiving).toBe(false)
  expect(being.busy()).toBe(false)
  transport.mockResolvedValueOnce(text('recovered'))
  expect(await hear('bob', 'after timeout')).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'recovered',
  })
  expect(being.receiving).toBe(false)
})

test('a timed-out queued A2A turn resets a stuck lane and later A2A turns recover', async () => {
  const { being, transport, options, hear } = setup({ FRIDAY_BEING_A2A_TIMEOUT_MS: '25' }, true)
  await being.connect(options)
  let release!: (response: Response) => void
  transport.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve
      }),
  )
  const owner = being.send('s', 'owner hangs', () => {}, never)
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1))
  expect(await hear('bob', 'queued while owner stuck')).toEqual({
    state: 'TASK_STATE_FAILED',
    text: 'FAILED: A2A_TIMEOUT',
  })
  expect(being.receiving).toBe(false)
  transport.mockResolvedValueOnce(text('after reset'))
  expect(await hear('bob', 'after lane reset')).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'after reset',
  })
  expect(being.receiving).toBe(false)
  release(text('owner done'))
  expect(await owner).toMatchObject({ type: 'error' })
})

test('canceling an A2A request before its queued turn starts releases it without a guest', async () => {
  const { being, transport, options, port } = setup({}, true)
  await being.connect(options)
  let release!: (response: Response) => void
  transport.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve
      }),
  )
  const owner = being.send('s', 'owner hangs', () => {}, never)
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1))
  const client = createClient(async function* (body) {
    const reply = await port().receive('bob', body, '1.0')
    yield reply as string
  })
  const { task } = await client.send({
    message: { messageId: 'm-cancel', role: 'ROLE_USER', parts: [{ text: 'cancel queued' }] },
    configuration: { returnImmediately: true },
  })
  const canceled = await client.cancel(task!.id)
  expect(canceled.status.state).toBe('TASK_STATE_CANCELED')
  expect(being.receiving).toBe(false)
  expect(being.activity.lane).toMatchObject({ label: 'owner', session: 's' })
  expect(being.activity.guest).toBe(0)
  expect(being.activity.queued).toBe(0)
  release(text('owner done'))
  expect(await owner).toMatchObject({ type: 'done', output: 'owner done' })
})


test('a timed-out A2A turn behind a permanently stuck external lane resets it', async () => {
  const { being, transport, options, hear } = setup(
    { FRIDAY_BEING_A2A_TIMEOUT_MS: '20' },
    true,
    { tail: new Promise(() => {}) },
  )
  await being.connect(options)
  expect(await hear('bob', 'queued behind stuck lane')).toEqual({
    state: 'TASK_STATE_FAILED',
    text: 'FAILED: A2A_TIMEOUT',
  })
  expect(being.receiving).toBe(false)
  expect(being.activity.lane).toBeNull()
  expect(being.activity.queued).toBe(0)
  transport.mockResolvedValueOnce(text('recovered after external reset'))
  expect(await hear('bob', 'after external reset')).toEqual({
    state: 'TASK_STATE_COMPLETED',
    text: 'recovered after external reset',
  })
})


