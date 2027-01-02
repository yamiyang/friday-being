import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as client from '../../packages/being/src/client.js'
import { openSessions } from '../../packages/being/src/conversations.js'

const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
const identity = { name: 'Rio', gender: '', persona: 'reader' }
function home() {
  const path = mkdtempSync(join(tmpdir(), 'rt-'))
  onTestFinished(() => rmSync(path, { recursive: true, force: true }))
  return path
}
function setup() {
  const dir = home()
  const transport = vi.fn<typeof fetch>()
  const open = () => client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport)
  const task = { name: 'Rio', session: 'session', id: 'one' }
  const input = { ...task, identity, model, cwd: dir, message: 'remember me' }
  return { open, dir, task, input, transport }
}
function answer(content: string) {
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
            { type: 'function', id: 'one', function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
    usage: { completion_tokens: 3, prompt_tokens: 4 },
  })
}
test('one execution authority per home deduplicates across clients and restarts', async () => {
  expect(client).toHaveProperty('openRuntime')
  const { open, task, input, transport } = setup()
  const rt = open()
  expect(() => open()).toThrow()
  transport.mockResolvedValueOnce(answer('hello'))
  const a = rt.submit(input)
  expect(rt.submit(input)).toBe(a)
  expect(() => rt.submit({ ...input, message: 'changed' })).toThrow('CONFLICT')
  expect(() => rt.submit({ ...input, id: 'two' })).toThrow('BUSY')
  expect(rt.read({ ...task, name: 'other' }, 0)).toBeUndefined()
  expect(rt.read({ ...task, session: 'other' }, 0)).toBeUndefined()
  await a
  expect(rt.read(task, 0)).toMatchObject({
    reply: { type: 'done', output: 'hello' },
    events: [{ type: 'thinking' }, { type: 'text', text: 'hello' }],
  })
  expect(rt.read(task, 2)?.events).toEqual([])
  expect(rt.recent('Rio')).toMatchObject([{ ...task, state: 'done' }])
  rt.tick()
  await rt.close()
  const second = open()
  await second.submit(input)
  expect(second.read(task, 0)?.reply).toMatchObject({ type: 'done', output: 'hello' })
  expect(transport).toHaveBeenCalledOnce()
  second.forget('Rio', 'session')
  expect(second.read(task, 0)).toBeUndefined()
  await second.close()
})
test('two Beings can run concurrently and a canceled approval cannot transfer', async () => {
  const { open, dir, task, input, transport } = setup()
  const rt = open()
  writeFileSync(join(dir, 'package.json'), 'safe')
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: 'package.json', content: 'replace' }))
    .mockResolvedValueOnce(answer('Bob'))
  const a = rt.submit(input)
  await vi.waitFor(() => expect(rt.read(task, 0)?.events.at(-1)?.type).toBe('approval'))
  expect(() => rt.forget('Rio', 'session')).toThrow('BUSY')
  expect(rt.approve(task, 'wrong', true)).toBe(false)
  const b = { ...input, name: 'Bob', identity: { ...identity, name: 'Bob' } }
  await rt.submit(b)
  expect(rt.read(b, 0)?.reply).toMatchObject({ output: 'Bob' })
  expect(rt.cancel({ ...task, id: 'wrong' })).toBe(false)
  expect(rt.cancel(task)).toBe(true)
  await a
  expect(rt.read(task, 0)?.reply).toMatchObject({ code: 'STOP' })
  expect(rt.approve(task, 'old', true)).toBe(false)
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('safe')
  await rt.close()
})
test('a confirmed write remains inspectable on a failed response and never replays', async () => {
  const { open, dir, task, input, transport } = setup()
  const rt = open()
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: 'a.txt', content: 'once' }))
    .mockResolvedValueOnce(new Response('', { status: 401 }))
  await rt.submit(input)
  expect(rt.read(task, 0)).toMatchObject({
    reply: { type: 'error' },
    receipts: [{ name: 'fs.write', state: 'returned' }],
  })
  expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('once')
  await rt.submit(input)
  expect(transport).toHaveBeenCalledTimes(2)
  await rt.close()
})

test('a crash between intent and receipt requires an explicit observation, never a rerun', async () => {
  const { open, input, task, transport, dir } = setup()
  const rt = open()
  const run = rt.submit.bind(rt)
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: 'a.txt', content: 'once' }))
    .mockResolvedValueOnce(answer('ok'))
  await run(input)
  await rt.close()
  const db = new DatabaseSync(join(dir, '.friday', 'being', 'runtime.sqlite'))
  db.exec("UPDATE turns_v1 SET reply=NULL,receipts=json_set(receipts,'$[0].state','pending')")
  db.close()
  const recovered = open()
  expect(recovered.read(task, 0)?.reply).toMatchObject({ code: 'NEEDS_RECONCILIATION' })
  await recovered.submit(input)
  expect(transport).toHaveBeenCalledTimes(2)
  expect(recovered.resolve(task, 'observed file')).toBe(true)
  expect(recovered.resolve(task, 'again')).toBe(false)
  expect(recovered.read(task, 0)?.reply).toMatchObject({
    code: 'RECONCILED',
    text: 'observed file',
  })
  await recovered.close()
})
import { DatabaseSync } from 'node:sqlite'

test('a pair of local clients follow one task, approve it once and detach independently', async () => {
  expect(client).toHaveProperty('listenRuntime')
  const { dir, input, task, transport } = setup()
  const server = await client.listenRuntime(dir, {}, transport)
  const a = client.runtimeClient(dir)
  const b = client.runtimeClient(dir)
  try {
    expect(await a.call({ op: 'ping' })).toBe('being/1')
    expect(await b.call({ op: 'read', task, after: 0 })).toBeNull()
    transport.mockResolvedValueOnce(tool('sandbox_exec', { command: 'printf unsafe' }))
    const stop = new AbortController()
    const events: client.Event[] = []
    const pending = a.send(input, (event) => events.push(event), stop.signal)
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe('approval'), { timeout: 5000 })
    const approval = events.at(-1) as { id: string }
    expect(await b.call({ op: 'recent', name: task.name })).toMatchObject([
      { ...task, state: 'running' },
    ])
    expect(await b.call({ op: 'approve', task, id: approval.id, allow: false })).toBe(true)
    expect(await pending).toMatchObject({ type: 'error', code: 'DENIED' })
    expect(await b.follow(task, vi.fn(), stop.signal)).toMatchObject({ code: 'DENIED' })
    expect(await b.call({ op: 'resolve', task, note: 'no' })).toBe(false)
    expect(await b.call({ op: 'cancel', task })).toBe(false)
    await expect(b.call({ op: 'submit', input: { ...input, message: 'fork' } })).rejects.toThrow(
      'CONFLICT',
    )
    await b.call({ op: 'forget', name: task.name, session: task.session })
    await expect(b.follow(task, vi.fn(), stop.signal)).rejects.toThrow('NOT_FOUND')
  } finally {
    await server.close()
  }
  await expect(b.call({ op: 'ping' })).rejects.toThrow()
})
test('a stopped listener cannot cancel work on disconnect, explicit cancellation can', async () => {
  const { dir, input, task, transport } = setup()
  const server = await client.listenRuntime(dir, {}, transport)
  const a = client.runtimeClient(dir)
  transport.mockResolvedValueOnce(tool('sandbox_exec', { command: 'printf unsafe' }))
  try {
    const ctl = new AbortController()
    const sent = a.send(input, () => ctl.abort('DISCONNECTED'), ctl.signal)
    expect(await sent).toMatchObject({ code: 'DISCONNECTED' })
    const cancel = new AbortController()
    cancel.abort('STOP')
    expect(await a.follow(task, vi.fn(), cancel.signal)).toMatchObject({ code: 'STOP' })
    await vi.waitFor(async () =>
      expect(await a.call({ op: 'recent', name: task.name })).toMatchObject([{ state: 'STOP' }]),
    )
  } finally {
    await server.close()
  }
})

test('discovery starts one local service on demand and reuses it without a model probe', async () => {
  expect(client).toHaveProperty('ensureRuntime')
  const { dir, transport } = setup()
  let server: Awaited<ReturnType<typeof client.listenRuntime>>
  const launch = vi.fn(async () => {
    server = await client.listenRuntime(dir, {}, transport)
  })
  const a = await client.ensureRuntime(dir, launch)
  const b = await client.ensureRuntime(dir, launch)
  expect(await a.call({ op: 'ping' })).toBe(await b.call({ op: 'ping' }))
  expect(launch).toHaveBeenCalledOnce()
  expect(transport).not.toHaveBeenCalled()
  await server!.close()
})

test('local shutdown releases the lock and cannot kill a busy execution', async () => {
  const { dir, input, transport } = setup()
  const service = await client.listenRuntime(dir, {}, transport)
  const ipc = client.runtimeClient(dir)
  transport.mockResolvedValueOnce(tool('sandbox_exec', { command: 'node -v' }))
  await ipc.call({ op: 'submit', input })
  try {
    expect(await ipc.call({ op: 'shutdown' })).toBe(false)
    await ipc.call({ op: 'cancel', task: input })
    await vi.waitFor(async () => expect(await ipc.call({ op: 'shutdown' })).toBe(true))
    await vi.waitFor(async () => await expect(ipc.call({ op: 'ping' })).rejects.toThrow())
  } finally {
    await service.close()
  }
})

test('one resident keeps its Critic across turns and never carries a grant to another workspace', async () => {
  const { dir, input, transport } = setup()
  const rt = client.openRuntime(dir, {}, transport)
  transport.mockImplementation(async () => answer('ok'))
  await rt.submit(input)
  await rt.submit({ ...input, id: 'two', message: 'thanks, that works' })
  expect(transport).toHaveBeenCalledTimes(3)
  await rt.submit({ ...input, id: 'three', mode: '--no-body', cwd: home() })
  expect(String(transport.mock.calls.at(-1)![1]!.body)).not.toContain('fs_write')
  await rt.close()
})

import { mkdirSync, symlinkSync, unlinkSync, statSync } from 'node:fs'
import { createConnection, createServer, Socket } from 'node:net'
import { once } from 'node:events'
import { listener } from '../../packages/being/src/ipc.js'
import { runtimeFactory } from '../../packages/being/src/runtime.js'

test('sockets never overwrite user files, follow store links or silently truncate paths', async () => {
  const { dir, open, transport } = setup()
  const root = join(dir, '.friday', 'being')
  mkdirSync(join(dir, '.friday'))
  symlinkSync(home(), root)
  expect(open).toThrow('INVALID_BEING_PATH')
  unlinkSync(root)
  mkdirSync(root)
  const db = join(root, 'runtime.sqlite')
  symlinkSync(home(), db)
  expect(open).toThrow('INVALID_BEING_PATH')
  unlinkSync(db)
  const file = join(root, 'r.sock')
  writeFileSync(file, 'keep')
  await expect(client.listenRuntime(dir, {}, transport)).rejects.toThrow('INVALID_SOCKET')
  expect(readFileSync(file, 'utf8')).toBe('keep')
  expect(() => client.runtimeClient(join(dir, 'x'.repeat(110)))).toThrow('SOCKET_PATH_TOO_LONG')
  unlinkSync(file)
  const orphan = createServer()
  orphan.listen(file)
  await once(orphan, 'listening')
  const service = await client.listenRuntime(dir, {}, transport)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  await service.close()
  orphan.close()
})

test('commands reject incompatible versions and malformed requests without disclosing data', async () => {
  const { dir, transport } = setup()
  const rt = await client.listenRuntime(dir, {}, transport)
  const file = join(dir, '.friday', 'being', 'r.sock')
  async function raw(data: string) {
    const s = createConnection(file).setEncoding('utf8')
    s.end(data)
    let out = ''
    for await (const chunk of s) out += chunk
    return out
  }
  try {
    expect(await raw('{}')).toContain('INCOMPATIBLE_RUNTIME')
    expect(await raw('{"version":"being/1","command":{"op":"invalid"}}')).toContain('BAD_REQUEST')
    expect(await raw('x'.repeat(2 ** 24 + 1)).catch(() => '')).toBe('')
  } finally {
    await rt.close()
  }
  const other = createServer((s) => s.on('data', () => s.end('{"value":"other/1"}')))
  other.listen(file)
  await once(other, 'listening')
  await expect(client.ensureRuntime(dir, vi.fn())).rejects.toThrow('INCOMPATIBLE_RUNTIME')
  other.close()
})

test('startup waits for a concurrent winner rather than launching a second service', async () => {
  const { dir, transport } = setup()
  let server: ReturnType<typeof client.listenRuntime>
  const launch = vi.fn(() => {
    setTimeout(() => {
      server = client.listenRuntime(dir, {}, transport)
    }, 100)
  })
  await client.ensureRuntime(dir, launch)
  expect(launch).toHaveBeenCalledOnce()
  await (await server!).close()
})
test('a broken local IPC peer can time out on either side and release its descriptor', async () => {
  const { dir, transport } = setup()
  const service = await client.listenRuntime(dir, {}, transport)
  const file = join(dir, '.friday', 'being', 'r.sock')
  const original = Socket.prototype.setTimeout
  const spy = vi.spyOn(Socket.prototype, 'setTimeout').mockImplementation(function (
    this: Socket,
    ms,
    callback,
  ) {
    return original.call(this, ms === 5000 ? 10 : ms, callback)
  })
  try {
    const slow = createConnection(file)
    await once(slow, 'close')
    const abort = createConnection(file)
    await once(abort, 'connect')
    abort.write('x'.repeat(80000))
    abort.destroy()
  } finally {
    spy.mockRestore()
    await service.close()
  }
  const bad = createServer({ allowHalfOpen: true }, (s) => s.on('data', () => s.destroy()))
  bad.listen(file)
  await once(bad, 'listening')
  const expire = vi.spyOn(Socket.prototype, 'setTimeout').mockImplementation(function (
    this: Socket,
    ms,
    callback,
  ) {
    if (ms === 10000) queueMicrotask(callback!)
    return this
  })
  try {
    await expect(client.runtimeClient(dir).call({ op: 'ping' })).rejects.toThrow()
  } finally {
    expire.mockRestore()
    bad.close()
  }
})
test('an IPC peer that disconnects before its reply hits the server socket error path', async () => {
  const { dir, transport } = setup()
  const service = await client.listenRuntime(dir, {}, transport)
  const file = join(dir, '.friday', 'being', 'r.sock')
  const destroy = vi.spyOn(Socket.prototype, 'destroy')
  try {
    const socket = createConnection(file)
    await once(socket, 'connect')
    socket.destroy()
    await once(socket, 'close')
    await vi.waitFor(() =>
      expect(destroy.mock.contexts.some((context) => context !== socket)).toBe(true),
    )
  } finally {
    destroy.mockRestore()
    await service.close()
  }
})
test('invalid model, mismatched identity, evicted cursors and failed calls preserve the original result', async () => {
  const { open, input, task, transport } = setup()
  const rt = open()
  expect(() => rt.submit({ ...input, name: 'other' })).toThrow('INVALID_IDENTITY')
  expect(() => rt.submit({ ...input, model: { ...model, apiKey: '' } })).toThrow()
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: '/etc/invalid', content: 'not sent' }))
    .mockImplementation(async () => answer('ok'))
  for (let i = 0; i < 17; i++) await rt.submit({ ...input, id: 'n' + i })
  expect(rt.read({ ...task, id: 'n0' }, 0)).toMatchObject({
    events: [],
    receipts: [{ state: 'failed' }],
    reply: { output: 'ok' },
  })
  expect(rt.delivered(task, 'wrong', 'wrong')).toBe(false)
  await rt.close()
})
test('pending deliveries can be claimed only once and are bound to operation and channel', async () => {
  const { open, input, task, transport } = setup()
  const rt = open()
  transport
    .mockResolvedValueOnce(tool('contact_list', {}))
    .mockResolvedValueOnce(answer('recovered'))
  const pending = rt.submit({
    ...input,
    channel: {
      token: 'abc',
      targets: {},
      tools: [{ name: 'contact.list', fields: [], write: false, approval: false }],
    },
  })
  await vi.waitFor(() => expect(rt.read(task, 0)?.receipts).toHaveLength(1))
  expect(rt.read(task, 0, 'wrong')!.delivery).toBeUndefined()
  const delivery = rt.read(task, 0, 'abc')!.delivery!
  const id = delivery.context.executionId
  expect(rt.read(task, 0, 'abc')!.delivery).toBeUndefined()
  expect(rt.delivered(task, 'wrong', id)).toBe(false)
  expect(rt.delivered(task, 'abc', 'wrong')).toBe(false)
  expect(rt.delivered(task, 'abc', id)).toBe(true)
  await pending
  expect(rt.read(task, 0)!.reply?.type).toBe('done')
  await rt.close()
})
test('shutdown releases blocked channel calls and ticks skip active lanes', async () => {
  const { open, input, task, transport } = setup()
  const rt = open()
  transport.mockResolvedValueOnce(tool('contact_list', {}))
  const turn = rt.submit({
    ...input,
    channel: {
      token: 'abc',
      targets: {},
      tools: [{ name: 'contact.list', fields: [], write: false, approval: false }],
    },
  })
  await vi.waitFor(() => expect(rt.read(task, 0)?.receipts).toHaveLength(1))
  rt.tick()
  await rt.close()
  await turn
})
test('a worker crash after a tool request is ambiguous and the bounded live buffer never grows indefinitely', async () => {
  const { dir, input, task } = setup()
  const native = client.openLibrary(dir, {})
  const actor = native.open(identity)
  const store = {
    ...native,
    open: () => ({
      ...actor,
      send: async (_s: string, _m: string, emit: (e: client.Event) => void) => {
        for (let i = 0; i < 2050; i++) emit({ type: 'thinking' })
        emit({ type: 'tool', name: 'fs.write', id: 'write', args: {} })
        throw Error('lost')
      },
    }),
  }
  const rt = runtimeFactory(() => store)(dir, {}, vi.fn<typeof fetch>())
  await rt.submit(input)
  const snapshot = rt.read(task, 0)!
  expect(snapshot.reply).toMatchObject({ code: 'NEEDS_RECONCILIATION' })
  expect(snapshot.events).toHaveLength(2048)
  expect(snapshot.cursor).toBe(2051)
  await rt.close()
})
test('a rejected async dispatch does not take down later clients', async () => {
  const { dir, input, transport } = setup()
  const service = await listener((home, env) => ({
    ...client.openRuntime(home, env, transport),
    submit: async () => {
      throw Error('store offline')
    },
    recent: () => {
      throw 'invalid'
    },
  }))(dir, {}, vi.fn<typeof fetch>())
  try {
    const ipc = client.runtimeClient(dir)
    expect(await ipc.call({ op: 'submit', input })).toBe(true)
    await expect(ipc.call({ op: 'recent', name: 'x' })).rejects.toThrow('BAD_REQUEST')
  } finally {
    await service.close()
  }
})

test('a delayed subscriber can reconstruct the current draft past the live cursor window', async () => {
  const { dir, input, task } = setup()
  const native = client.openLibrary(dir, {})
  const actor = native.open(identity)
  const rt = runtimeFactory(() => ({
    ...native,
    open: () => ({
      ...actor,
      send: async (_s: string, _m: string, emit: (event: client.Event) => void) => {
        emit({ type: 'text', text: 'prefix:' })
        for (let i = 0; i < 2050; i++) emit({ type: 'text', text: 'x' })
        return { type: 'done' as const, steps: 1, used: 1, output: 'ok' }
      },
    }),
  }))(dir, {}, vi.fn<typeof fetch>())
  await rt.submit(input)
  const late = rt.read(task, 0)!
  expect(late.events.flatMap((e) => (e.type === 'text' ? e.text : '')).join('')).toBe(
    'prefix:' + 'x'.repeat(2050),
  )
  expect(rt.read(task, 2050)?.events).toEqual([{ type: 'text', text: 'x' }])
  await rt.close()
})
test('cancelling while a write receipt is missing preserves uncertainty', async () => {
  const { dir, input, task } = setup()
  const native = client.openLibrary(dir, {})
  const actor = native.open(identity)
  const rt = runtimeFactory(() => ({
    ...native,
    open: () => ({
      ...actor,
      send: async (
        _s: string,
        _m: string,
        emit: (event: client.Event) => void,
        signal: AbortSignal,
      ) => {
        emit({ type: 'tool', name: 'fs.write', id: 'op', args: {} })
        await once(signal, 'abort')
        throw Error('interrupted')
      },
    }),
  }))(dir, {}, vi.fn<typeof fetch>())
  const sent = rt.submit(input)
  rt.cancel(task)
  await sent
  expect(rt.read(task, 0)?.reply).toMatchObject({ code: 'NEEDS_RECONCILIATION' })
  await rt.close()
})
test('the CLI endpoint can opt out of a workspace even if an earlier Chat host shared one', async () => {
  const { open, task, input, transport } = setup()
  const runtime = open()
  transport.mockImplementation(async () => answer('ok'))
  await runtime.submit(input)
  await runtime.submit({ ...input, id: 'changed', localExec: false })
  expect(String(transport.mock.calls[0]![1]!.body)).toContain('sandbox_exec')
  expect(String(transport.mock.calls[1]![1]!.body)).not.toContain('sandbox_exec')
  expect(runtime.read(task, 0)?.reply).toHaveProperty('type', 'done')
  await runtime.close()
})

test('authorized writes transition from waiting for review to a matching receipt', async () => {
  const { open, input, task, transport, dir } = setup()
  const rt = open()
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: 'package.json', content: '{}' }))
    .mockResolvedValueOnce(answer('done'))
  const pending = rt.submit(input)
  await vi.waitFor(() => expect(rt.read(task, 0)?.events.at(-1)?.type).toBe('approval'))
  const receipt = rt.read(task, 0)!.receipts[0]!
  expect(receipt.state).toBe('review')
  expect(rt.approve(task, receipt.id, true)).toBe(true)
  await pending
  expect(rt.read(task, 0)?.receipts).toMatchObject([{ id: receipt.id, state: 'returned' }])
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{}')
  await rt.close()
})

test('a second client can lower the Critic ceiling and cannot exceed the host ceiling', async () => {
  for (const [host, clientLimit] of [
    ['8192', 0],
    ['0', 8192],
  ] as const) {
    const { dir, input, transport } = setup()
    const rt = client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: host }, transport)
    transport.mockImplementation(async () => answer('detail '.repeat(30)))
    await rt.submit(input)
    await rt.submit({
      ...input,
      id: 'second',
      message: 'request '.repeat(20),
      criticTokens: clientLimit,
    })
    await rt.close()
    expect(transport).toHaveBeenCalledTimes(2)
  }
})

test('the journal distinguishes rejected HTTP attempts, received headers and a lost response', async () => {
  const { open, input, transport } = setup()
  transport
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(answer('ok'))
    .mockRejectedValueOnce(Error('disconnected'))
  const runtime = open()
  const lost = { ...input, id: 'lost' }
  await runtime.submit(input)
  await runtime.submit(lost)
  await runtime.close()
  const restarted = open()
  try {
    expect(restarted.read(input, 0)?.attempts).toEqual([
      { id: 1, httpStatus: 429 },
      { id: 2, httpStatus: 200 },
    ])
    expect(restarted.read(lost, 0)?.attempts).toEqual([
      { id: 3, httpStatus: null },
      { id: 4, httpStatus: null },
      { id: 5, httpStatus: null },
    ])
    expect(transport).toHaveBeenCalledTimes(5)
    restarted.forget(input.name, input.session)
  } finally {
    await restarted.close()
  }
  const journal = new DatabaseSync(join(input.cwd, '.friday', 'being', 'runtime.sqlite'))
  expect(journal.prepare('SELECT * FROM attempts_v1').all()).toEqual([])
  journal.close()
})

test('a native channel stays live without a submitting client, refreshes once and revokes on disconnect', async () => {
  const { dir, input, transport } = setup()
  transport.mockImplementation(async () => answer('from Rio'))
  let port!: client.ChannelPort
  const stop = vi.fn()
  const adapter = {
    relay: vi.fn(async () => 'ws://127.0.0.1:7447/relay'),
    open: vi.fn(
      (): client.ConnectOptions => ({
        self: 'rio',
        owner: 'owner',
        contacts: () => [
          { id: 'owner', kind: 'human', name: 'Owner', owner: true, channel: 'chat' },
        ],
        channels: [
          {
            name: 'chat',
            endToEnd: true,
            start(value) {
              port = value
              return stop
            },
            async *call() {},
          },
        ],
      }),
    ),
    close: vi.fn(),
  }
  const rt = await client.listenRuntime(dir, {}, transport, adapter)
  const ipc = client.runtimeClient(dir)
  const entry = { identity, model, cwd: dir, noBody: true, config: { key: 'synthetic-secret' } }
  const sync = { op: 'channels', scope: 'desktop', owner: 'device', entries: [entry] } as const
  try {
    expect(await ipc.call({ op: 'hasChannels' })).toBe(true)
    expect(await ipc.call({ op: 'relay', path: dir })).toBe('ws://127.0.0.1:7447/relay')
    for (let i = 0; i < 2; i++)
      expect(await ipc.call(sync)).toMatchObject([
        { name: 'Rio', uncertain: [], tools: expect.arrayContaining(['contact.send']) },
      ])
    expect(adapter.open).toHaveBeenCalledOnce()
    expect(transport).not.toHaveBeenCalled()
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method: 'SendMessage',
      id: 1,
      params: {
        message: { role: 'ROLE_USER', messageId: 'msg', parts: [{ text: 'private hello' }] },
      },
    })
    const deliver = async () => {
      const raw = await port.receive('owner', body, '1.0')
      const response = JSON.parse(String(raw))
      let task = response.result.task
      while (task.status.state === 'TASK_STATE_WORKING' || task.status.state === 'TASK_STATE_SUBMITTED') {
        await new Promise((resolve) => setTimeout(resolve, 2))
        task = JSON.parse(
          String(await port.receive('owner', JSON.stringify({ jsonrpc: '2.0', method: 'GetTask', id: 2, params: { id: task.id } }), '1.0')),
        ).result
      }
      return JSON.stringify(task)
    }
    expect(await deliver()).toContain('from Rio')
    expect(await deliver()).toContain('from Rio')
    expect(transport).toHaveBeenCalledOnce()
    expect(String(transport.mock.calls[0]![1]!.body)).not.toContain('fs_write')
    await ipc.send(input, vi.fn(), new AbortController().signal)
    expect(String(transport.mock.calls[1]![1]!.body)).toContain('contact_send')
    await ipc.call({ ...sync, entries: [] })
    expect(stop).toHaveBeenCalledOnce()
    await ipc.send({ ...input, id: 'after' }, vi.fn(), new AbortController().signal)
    expect(String(transport.mock.calls[2]![1]!.body)).not.toContain('contact_send')
    await ipc.call(sync)
    await ipc.call({ ...sync, owner: 'other-device' })
    expect(stop).toHaveBeenCalledTimes(2)
    for (const device of ['device', 'other-device']) {
      await ipc.send({ ...input, id: device, device }, vi.fn(), new AbortController().signal)
      expect(String(transport.mock.calls.at(-1)![1]!.body).includes('contact_send')).toBe(
        device === 'other-device',
      )
    }
    await expect(ipc.call({ ...sync, scope: 'other' })).rejects.toThrow('ALREADY_CONNECTED')
    await expect(
      ipc.call({
        ...sync,
        owner: 'other-device',
        settle: { name: 'Rio', contact: 'nobody', task: 'none', succeeded: false, text: 'no' },
      }),
    ).rejects.toThrow()
    await expect(
      ipc.call({ ...sync, entries: [{ ...entry, model: { ...model, apiKey: '' } }] }),
    ).rejects.toThrow()
    await ipc.call(sync)
  } finally {
    await rt.close()
  }
  expect(adapter.close).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledTimes(4)
  expect(readFileSync(join(dir, '.friday', 'being', 'runtime.sqlite'), 'latin1')).not.toContain(
    'synthetic-secret',
  )
})

test('a runtime with no channel plugin reports unavailable without accepting secrets', async () => {
  const { dir, transport } = setup()
  const rt = await client.listenRuntime(dir, {}, transport)
  try {
    const ipc = client.runtimeClient(dir)
    expect(await ipc.call({ op: 'hasChannels' })).toBe(false)
    await expect(ipc.call({ op: 'relay', path: dir })).rejects.toThrow('NO_CHANNEL_ADAPTER')
    await expect(
      ipc.call({ op: 'channels', scope: 'one', owner: 'two', entries: [] }),
    ).rejects.toThrow('NO_CHANNEL_ADAPTER')
  } finally {
    await rt.close()
  }
})

test('an encrypted incoming turn protects its lane from idle shutdown', async () => {
  const { dir, transport } = setup()
  let release!: (response: Response) => void
  transport.mockImplementationOnce(
    () =>
      new Promise((r) => {
        release = r
      }),
  )
  let port!: client.ChannelPort
  const stop = vi.fn()
  const adapter: client.ChannelAdapter = {
    relay: vi.fn(),
    close: vi.fn(),
    open: () => ({
      self: 'rio',
      contacts: () => [{ id: 'peer', name: 'Peer', kind: 'human', channel: 'chat' }],
      channels: [
        {
          name: 'chat',
          endToEnd: true,
          start(own) {
            port = own
            return stop
          },
          async *call() {},
        },
      ],
    }),
  }
  const rt = await client.listenRuntime(dir, {}, transport, adapter)
  const ipc = client.runtimeClient(dir)
  try {
    await ipc.call({
      op: 'channels',
      scope: 'd',
      owner: 'o',
      entries: [{ identity, model, cwd: dir, config: {} }],
    })
    const pending = port.receive(
      'peer',
      JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'SendMessage',
        params: { message: { role: 'ROLE_USER', messageId: 'msg', parts: [{ text: 'hello' }] } },
      }),
      '1.0',
    )
    await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce())
    const shutdown = await ipc.call({ op: 'shutdown' })
    release(answer('received'))
    await pending
    expect(shutdown).toBe(false)
    expect(await ipc.call({ op: 'shutdown' })).toBe(true)
  } finally {
    await rt.close()
  }
})

test('enrollment is per identity, sealed by an OS secret, fails closed and survives a restart without a browser', async () => {
  const { dir, transport } = setup()
  const keys = new Map<string, string>()
  const vault = {
    read: (id: string) => keys.get(id)!,
    write: (id: string, key: string) => {
      keys.set(id, key)
    },
    remove: (id: string) => {
      keys.delete(id)
    },
  }
  const adapter = {
    open: vi.fn(() => ({ self: 'a', channels: [], contacts: () => [] })),
    relay: vi.fn(),
    close: vi.fn(),
  }
  const start = () => client.listenRuntime(dir, {}, transport, adapter, vault)
  const ipc = client.runtimeClient(dir)
  const entry = { identity, model, cwd: dir, config: { key: 'secret-book' } }
  const sync = {
    op: 'channels',
    scope: 'profile',
    owner: 'device',
    entries: [entry, { ...entry, identity: { ...identity, name: 'Ivy' } }],
  } as const
  const cmd = (action: 'enroll' | 'unenroll' | 'channels-status', name = 'Rio') =>
    ipc.call({ op: 'mailbox', action, name })
  let host = await start()
  try {
    await expect(cmd('enroll')).rejects.toThrow('NOT_CONNECTED')
    await ipc.call(sync)
    const first = await cmd('enroll')
    expect(first).toMatchObject({ connected: true, enrolled: true, locked: false })
    expect((await cmd('channels-status', 'Ivy')).enrolled).toBe(false)
    expect(keys.size).toBe(1)
    await host.close()
    const file = readFileSync(join(dir, '.friday', 'being', 'runtime.sqlite')).toString()
    for (const value of ['secret-book', model.apiKey, ...keys.values()])
      expect(file).not.toContain(value)
    host = await start()
    expect(await cmd('channels-status')).toEqual(first)
    expect(adapter.open).toHaveBeenCalledTimes(3)
    expect((await cmd('channels-status', 'Ivy')).connected).toBe(false)
    await host.close()
    const [id] = keys.keys()
    keys.set(id!, 'f'.repeat(64))
    host = await start()
    expect(await cmd('channels-status')).toMatchObject({
      connected: false,
      locked: true,
      enrolled: true,
    })
    await ipc.call(sync)
    await cmd('enroll')
    await ipc.call(sync)
    expect((await cmd('channels-status')).enrolled).toBe(true)
    await ipc.call({ ...sync, owner: 'other' })
    expect(keys.size).toBe(0)
    await cmd('enroll')
    await ipc.call({ ...sync, entries: [] })
    expect((await cmd('channels-status')).enrolled).toBe(false)
    await ipc.call(sync)
    await cmd('enroll')
    expect(await cmd('unenroll')).toMatchObject({ connected: true, enrolled: false })
    expect(keys.size).toBe(0)
    await host.close()
    host = await client.listenRuntime(dir, {}, transport, adapter)
    await ipc.call(sync)
    await expect(cmd('enroll')).rejects.toThrow('NO_KEY_STORE')
    expect(transport).not.toHaveBeenCalled()
  } finally {
    await host.close()
  }
})

test('OS key stores receive only generated keys through stdin, with no plaintext fallback', () => {
  const key = 'a'.repeat(64)
  const run = vi.fn((_file: string, _args: string[], _input?: string) => key + '\n')
  for (const platform of ['darwin', 'linux']) {
    const store = client.osVault(platform, run)!
    store.write('abc', key)
    expect(run.mock.calls.at(-2)![2]).toContain(key)
    expect(store.read('abc')).toBe(key)
    store.remove('abc')
    expect(run.mock.calls.every(([, args]) => !args.join(' ').includes(key))).toBe(true)
  }
  expect(client.osVault('win32', run)).toBeUndefined()
  run.mockReturnValue('')
  expect(() => client.osVault('darwin', run)!.write('abc', key)).toThrow('LOCKED')
})

test('a corrupted account cannot inject another command into a key store', () => {
  const run = vi.fn()
  expect(() => client.osVault('darwin', run)!.write('abc\nquit', 'abcd')).toThrow('INVALID_KEY')
  expect(run).not.toHaveBeenCalled()
})

test('an enrolled local mailbox can be registered while the remote relay is disconnected', async () => {
  const { dir, transport, input } = setup()
  let ready = false
  const adapter = {
    open: () => ({ self: 'self', contacts: () => [], channels: [], relayReady: () => ready }),
    relay: vi.fn(),
    close: vi.fn(),
  }
  const host = await client.listenRuntime(dir, {}, transport, adapter)
  try {
    const ipc = client.runtimeClient(dir)
    const status = () => ipc.call({ op: 'mailbox', action: 'channels-status', name: 'Rio' })
    expect(await status()).toMatchObject({ providerConfigured: false })
    const connection = await ipc.call({
      op: 'channels',
      scope: 'desktop',
      owner: 'me',
      entries: [{ identity, model, cwd: input.cwd, config: {} }],
    })
    expect(connection[0]).toMatchObject({ relayReady: false })
    expect(await status()).toMatchObject({
      connected: true,
      relayReady: false,
      providerConfigured: true,
    })
    ready = true
    expect((await status()).relayReady).toBe(true)
    expect(transport).not.toHaveBeenCalled()
  } finally {
    await host.close()
  }
})

test('the device is part of a durable submission even if its display name and text coincide', async () => {
  const { open, transport, input } = setup()
  transport.mockResolvedValueOnce(answer('owner only'))
  const rt = open()
  try {
    await rt.submit({ ...input, device: 'first' })
    expect(() => rt.submit({ ...input, device: 'second' })).toThrow('CONFLICT')
    expect(transport).toHaveBeenCalledOnce()
  } finally {
    await rt.close()
  }
})

test('a startup plugin supplies a tool to a native turn with trusted context', async () => {
  const { dir, task, input, transport } = setup()
  const close = vi.fn()
  const execute = vi.fn(() => 'from plugin')
  const tools = vi.fn(() => ({
    name: 'fixture',
    version: '1',
    tools: [
      {
        name: 'fixture.read',
        description: 'Read fixture',
        fields: [],
        write: false,
        approval: false,
        execute,
      },
    ],
  }))
  const runtime = client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport, [
    { id: 'fixture', tools, close },
  ])
  transport.mockResolvedValueOnce(tool('fixture_read', {})).mockResolvedValueOnce(answer('ok'))
  try {
    await runtime.submit({ ...input, device: 'paired' })
    expect(tools).toHaveBeenCalledWith({ name: 'Rio', device: 'paired' })
    expect(execute).toHaveBeenCalledOnce()
    expect(runtime.read(task, 0)?.reply).toMatchObject({ type: 'done', output: 'ok' })
  } finally {
    await runtime.close()
  }
  expect(close).toHaveBeenCalledOnce()
})

test('a plan-only submission from the local runtime uses the Being account without a gateway key', async () => {
  const { open, dir, task, input, transport } = setup()
  const plans = client.openLocalPlans(dir, Date.now)
  const db = new DatabaseSync(join(dir, '.friday', 'being', 'plans.sqlite'))
  db.prepare(
    'INSERT INTO plan_accounts_v1(provider,id,subject,label,credential) VALUES(?,?,?,?,?)',
  ).run(
    'chatgpt',
    'local',
    'test',
    'Test account',
    JSON.stringify({
      access: 'synthetic',
      client: 'test-registration',
      refresh: 'fixture',
      expires: Date.now() + 3600000,
      scope: 'chatgpt.tokens.use.direct',
      label: 'Test account',
      subject: 'test',
    }),
  )
  db.close()
  plans.select('Rio', 'chatgpt', 'local', 'signed-in-model')
  plans.close()
  const rt = open()
  try {
    transport.mockResolvedValueOnce(
      new Response(
        'data: ' +
          JSON.stringify({
            type: 'response.completed',
            response: {
              usage: { input_tokens: 4, output_tokens: 2 },
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'plan reply' }] }],
            },
          }) +
          '\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    )
    await rt.submit({ ...input, model: undefined })
    expect(rt.read(task, 0)?.reply).toMatchObject({ type: 'done', output: 'plan reply' })
    expect(transport.mock.calls[0]).toMatchObject([
      'https://api.openai.com/v1/responses',
      { headers: { Authorization: 'Bearer synthetic' } },
    ])
  } finally {
    await rt.close()
  }
})

test('submissions carry attachments to the model and reject changes to the same turn', async () => {
  const { open, input, transport } = setup()
  const rt = open()
  const image = { mime: 'image/png' as const, data: 'aGVsbG8=' }
  transport.mockResolvedValueOnce(answer('seen'))
  await rt.submit({ ...input, attachments: [image] })
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body)).messages.at(-1)).toEqual({
    role: 'user',
    content: [
      { type: 'text', text: 'remember me' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
    ],
  })
  expect(() =>
    rt.submit({ ...input, attachments: [{ ...image, data: 'd29ybGQ=' }] }),
  ).toThrow('CONFLICT')
  expect(() => rt.submit({ ...input, id: 'bad', attachments: 'x' as never })).toThrow(
    'INVALID_ATTACHMENT',
  )
  await rt.close()
})

test('runtime sessions API lists, reads, stops and interjects owner messages over IPC', async () => {
  const { dir, input, task, transport } = setup()
  const server = await client.listenRuntime(dir, {}, transport)
  const api = client.runtimeClient(dir)
  try {
    expect(await api.sessions.list(task.name)).toEqual([])
    await expect(api.sessions.read(task.name, 'missing')).rejects.toThrow('NOT_FOUND')
    expect(await api.sessions.stop(task.name, 'missing')).toBe(false)
    await expect(api.sessions.interject(task.name, 'missing', 'x')).rejects.toThrow('NOT_FOUND')
    await expect(api.sessions.rename(task.name, 'missing', 'x')).rejects.toThrow('NOT_FOUND')
    transport.mockResolvedValueOnce(answer('hello'))
    await api.send(input, vi.fn(), new AbortController().signal)
    expect(await api.sessions.list(task.name)).toEqual([
      expect.objectContaining({
        id: task.session,
        kind: 'human',
        title: 'Owner',
        lastMessage: 'hello',
        status: 'idle',
      }),
    ])
    expect(await api.sessions.rename(task.name, task.session, 'Renamed chat')).toMatchObject({
      id: task.session,
      title: 'Renamed chat',
      lastMessage: 'hello',
      status: 'idle',
    })
    expect((await api.sessions.list(task.name))[0]!.title).toBe('Renamed chat')
    await expect(api.sessions.rename(task.name, task.session, ' ')).rejects.toThrow('INVALID_INPUT')
    await expect(api.sessions.rename(task.name, 'missing', 'x')).rejects.toThrow('NOT_FOUND')
    expect(await api.sessions.read(task.name, task.session)).toEqual([
      expect.objectContaining({
        senderId: 'owner',
        senderName: 'Owner',
        senderKind: 'human',
        role: 'user',
        text: 'remember me',
      }),
      expect.objectContaining({
        senderId: 'Rio',
        senderName: 'Rio',
        senderKind: 'agent',
        role: 'assistant',
        text: 'hello',
      }),
    ])
    const injected = await api.sessions.interject(task.name, task.session, 'owner note')
    expect(injected).toMatchObject({
      senderId: 'owner',
      senderName: 'Owner',
      senderKind: 'human',
      role: 'user',
      text: 'owner note',
    })
    const explicit = await api.sessions.interject(task.name, task.session, 'to owner', 'owner')
    expect(explicit.to).toBe('owner')
    expect(await api.sessions.read(task.name, task.session)).toContainEqual(injected)
    await expect(api.sessions.read(task.name, 'missing')).rejects.toThrow('NOT_FOUND')
    await expect(api.sessions.interject(task.name, 'missing', 'x')).rejects.toThrow('NOT_FOUND')
    expect(await api.sessions.stop(task.name, 'missing')).toBe(false)
    expect(await api.sessions.stop(task.name, task.session)).toBe(true)
    expect((await api.sessions.list(task.name))[0]!.status).toBe('stopped')
    transport.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Error('aborted')))
        }),
    )
    const pending = api.send(
      { ...input, id: 'two', message: 'next' },
      vi.fn(),
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2))
    expect(await api.sessions.stop(task.name, task.session)).toBe(true)
    await pending
    expect((await api.sessions.list(task.name))[0]!.status).toBe('stopped')
  } finally {
    await server.close()
  }
})


const beingActor = { kind: 'agent' as const, id: 'Rio', name: 'Rio', principalId: 'owner' }
const peerActor = { kind: 'agent' as const, id: 'peer', name: 'Peer', principalId: 'peer' }
const ownerActor = { kind: 'human' as const, id: 'owner', name: 'Owner', principalId: 'owner' }
const a2aMeta = {
  kind: 'a2a' as const,
  title: 'Topic',
  participants: [beingActor, peerActor, ownerActor],
  members: [
    { actorId: 'Rio', role: 'participant' as const },
    { actorId: 'peer', role: 'participant' as const },
    { actorId: 'owner', role: 'observer' as const },
  ],
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function messagesOf(ipc: ReturnType<typeof client.runtimeClient>, session: string) {
  return (await ipc.call({ op: 'sessions.read', name: 'Rio', session })) as {
    role: string
    text: string
    to?: string
  }[]
}
async function waitFor(check: () => Promise<boolean> | boolean, ms = 1000) {
  for (let i = 0; i < ms / 5; i++) {
    if (await check()) return
    await wait(5)
  }
  throw Error('WAIT_TIMEOUT')
}

test('owner interjection in an A2A session wakes that Being and records the reply to owner', async () => {
  const { dir, transport, input } = setup()
  const seed = client.openLibrary(dir, {}, dir, undefined, undefined, null)
  seed.open(identity).sessions.ensure('a2a-1', a2aMeta)
  seed.close()
  const rt = await client.listenRuntime(dir, {}, transport)
  const ipc = client.runtimeClient(dir)
  try {
    transport.mockResolvedValueOnce(answer('ready'))
    await ipc.send({ ...input, session: 'desk', id: 'seed' }, vi.fn(), new AbortController().signal)
    transport.mockResolvedValueOnce(answer('handled'))
    const msg = await ipc.call({
      op: 'sessions.interject',
      name: 'Rio',
      session: 'a2a-1',
      text: 'please handle this',
      to: 'Rio',
    })
    expect(msg).toMatchObject({ senderId: 'owner', text: 'please handle this', to: 'Rio' })
    await waitFor(async () =>
      (await messagesOf(ipc, 'a2a-1')).some((m) => m.role === 'assistant'),
    )
    expect(await messagesOf(ipc, 'a2a-1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ senderId: 'owner', role: 'user', text: 'please handle this', to: 'Rio' }),
        expect.objectContaining({ senderId: 'Rio', role: 'assistant', text: 'handled', to: 'owner' }),
      ]),
    )
    expect(String(transport.mock.calls.at(-1)![1]!.body)).toContain('please handle this')
    const db = new DatabaseSync(join(dir, '.friday', 'being', 'memory.sqlite'))
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM session_messages_v1 WHERE session=? AND pending=1').get('a2a-1') as { n: number }).n,
    ).toBe(0)
    db.close()
    const calls = transport.mock.calls.length
    const ownerMsg = await ipc.call({
      op: 'sessions.interject',
      name: 'Rio',
      session: 'a2a-1',
      text: 'just note',
      to: 'owner',
    })
    expect(ownerMsg.to).toBe('owner')
    await wait(30)
    expect(transport.mock.calls.length).toBe(calls)
    await expect(
      ipc.call({
        op: 'sessions.interject',
        name: 'Rio',
        session: 'a2a-1',
        text: 'to peer',
        to: 'peer',
      }),
    ).rejects.toThrow('INVALID_TARGET')
  } finally {
    await rt.close()
  }
})

test('interjections queue while busy and wake each target session after the active turn', async () => {
  const { dir, transport, input } = setup()
  const seed = client.openLibrary(dir, {}, dir, undefined, undefined, null)
  const actor = seed.open(identity)
  actor.sessions.ensure('a2a-1', a2aMeta)
  actor.sessions.ensure('a2a-2', { ...a2aMeta, title: 'Second' })
  seed.close()
  let release!: (value: Response) => void
  transport.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  const rt = await client.listenRuntime(dir, {}, transport)
  const ipc = client.runtimeClient(dir)
  try {
    const pendingTurn = ipc.send(
      { ...input, session: 'desk', id: 'slow' },
      vi.fn(),
      new AbortController().signal,
    )
    await waitFor(() => transport.mock.calls.length >= 1)
    await ipc.call({ op: 'sessions.interject', name: 'Rio', session: 'a2a-1', text: 'first', to: 'Rio' })
    await ipc.call({ op: 'sessions.interject', name: 'Rio', session: 'a2a-1', text: 'second', to: 'Rio' })
    await ipc.call({ op: 'sessions.interject', name: 'Rio', session: 'a2a-2', text: 'third', to: 'Rio' })
    await wait(35)
    transport.mockResolvedValueOnce(answer('handled first')).mockResolvedValueOnce(answer('handled second'))
    release(answer('slow done'))
    await pendingTurn
    await waitFor(async () => {
      const one = await messagesOf(ipc, 'a2a-1')
      const two = await messagesOf(ipc, 'a2a-2')
      return (
        one.some((m) => m.text === 'handled first') && two.some((m) => m.text === 'handled second')
      )
    })
    expect(await messagesOf(ipc, 'a2a-1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'handled first', to: 'owner' }),
      ]),
    )
    expect(await messagesOf(ipc, 'a2a-2')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'handled second', to: 'owner' }),
      ]),
    )
    await wait(30)
  } finally {
    await rt.close()
  }
})

test('interjections do not wake an observer, a human session, or an unknown identity', async () => {
  const { dir, transport } = setup()
  const seed = client.openLibrary(dir, {}, dir, undefined, undefined, null)
  const actor = seed.open(identity)
  actor.sessions.ensure('observer', {
    kind: 'group',
    title: 'Group',
    participants: [beingActor, peerActor],
    members: [
      { actorId: 'Rio', role: 'observer' },
      { actorId: 'peer', role: 'participant' },
    ],
  })
  actor.sessions.ensure('no-self', {
    kind: 'group',
    title: 'Other',
    participants: [peerActor],
    members: [{ actorId: 'peer', role: 'participant' }],
  })
  actor.sessions.ensure('human', {
    kind: 'human',
    title: 'Owner',
    participants: [ownerActor, beingActor],
    members: [
      { actorId: 'owner', role: 'participant' },
      { actorId: 'Rio', role: 'participant' },
    ],
  })
  const nova = seed.open({ name: 'Nova', gender: '', persona: '' })
  nova.sessions.ensure('s', {
    ...a2aMeta,
    participants: [
      { kind: 'agent', id: 'Nova', name: 'Nova', principalId: 'owner' },
      peerActor,
      ownerActor,
    ],
    members: [
      { actorId: 'Nova', role: 'participant' },
      { actorId: 'peer', role: 'participant' },
      { actorId: 'owner', role: 'observer' },
    ],
  })
  seed.close()
  const db = new DatabaseSync(join(dir, '.friday', 'being', 'memory.sqlite'))
  openSessions(db, JSON.stringify(['local', 'self', 'Ghost']), Date.now).ensure('s', {
    kind: 'a2a',
    title: 'Ghost topic',
    participants: [
      { kind: 'agent', id: 'Ghost', name: 'Ghost', principalId: 'owner' },
      ownerActor,
    ],
    members: [
      { actorId: 'Ghost', role: 'participant' },
      { actorId: 'owner', role: 'observer' },
    ],
  })
  db.close()
  const rt = await client.listenRuntime(dir, {}, transport)
  const ipc = client.runtimeClient(dir)
  try {
    for (const session of ['observer', 'no-self', 'human'])
      expect(
        (await ipc.call({
          op: 'sessions.interject',
          name: 'Rio',
          session,
          text: 'hi',
          to: 'Rio',
        })).to,
      ).toBe('Rio')
    const ghost = await ipc.call({
      op: 'sessions.interject',
      name: 'Ghost',
      session: 's',
      text: 'hi',
      to: 'Ghost',
    })
    expect(ghost.text).toBe('hi')
    const novaMsg = await ipc.call({
      op: 'sessions.interject',
      name: 'Nova',
      session: 's',
      text: 'wake',
      to: 'Nova',
    })
    expect(novaMsg.text).toBe('wake')
    await wait(60)
    expect(transport).not.toHaveBeenCalled()
  } finally {
    await rt.close()
  }
})


test('interjection wakes a Being from its stored identity before any client turn', async () => {
  const dir = home()
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(answer('woken'))
  const env = {
    FRIDAY_BASE_URL: 'https://example.invalid/v1',
    FRIDAY_MODEL: 'tiny',
    FRIDAY_API_KEY: 'fixture-key',
  }
  const seed = client.openLibrary(dir, env, dir, undefined, undefined, null)
  seed.open(identity).sessions.ensure('a2a-1', a2aMeta)
  seed.close()
  const rt = await client.listenRuntime(dir, env, transport)
  const ipc = client.runtimeClient(dir)
  try {
    await ipc.call({
      op: 'sessions.interject',
      name: 'Rio',
      session: 'a2a-1',
      text: 'wake up',
      to: 'Rio',
    })
    await waitFor(async () =>
      (await messagesOf(ipc, 'a2a-1')).some((m) => m.role === 'assistant'),
    )
    expect(await messagesOf(ipc, 'a2a-1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ senderId: 'Rio', role: 'assistant', text: 'woken', to: 'owner' }),
      ]),
    )
    expect(String(transport.mock.calls[0]![1]!.body)).toContain('wake up')
  } finally {
    await rt.close()
  }
})


test('closing clears pending interjection timers and stops the active turn', async () => {
  const { dir, transport, input } = setup()
  const seed = client.openLibrary(dir, {}, dir, undefined, undefined, null)
  seed.open(identity).sessions.ensure('a2a-1', a2aMeta)
  seed.close()
  transport.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Error('aborted')))
      }),
  )
  const rt = await client.listenRuntime(dir, {}, transport)
  const ipc = client.runtimeClient(dir)
  const pending = ipc.send({ ...input, session: 'desk', id: 'slow' }, vi.fn(), new AbortController().signal)
  await waitFor(() => transport.mock.calls.length >= 1)
  await ipc.call({
    op: 'sessions.interject',
    name: 'Rio',
    session: 'a2a-1',
    text: 'queued',
    to: 'Rio',
  })
  await rt.close()
  await pending.catch(() => {})
})


test('lifecycle status and focus are queryable through runtime IPC', async () => {
  const { dir, transport } = setup()
  const server = await client.listenRuntime(dir, {}, transport)
  const a = client.runtimeClient(dir)
  try {
    const status = await a.lifecycle.status()
    expect(status).toMatchObject({ now: expect.any(Number), focus: [], events: [] })
    expect(await a.lifecycle.focus('Rio')).toBeNull()
    const named = await a.lifecycle.status('Rio')
    expect(named).toMatchObject({ focus: [], events: [] })
  } finally {
    await server.close()
  }
})
