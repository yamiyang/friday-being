import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as client from '../../packages/being/src/client.js'
import { openBeing } from '../../packages/being/src/index.js'
import { InMemoryGroupBridge } from '../../packages/being/src/group.js'

const identity = { name: 'Rio', gender: '', persona: 'reader' }
const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
const base = 'http://group-bridge.test/local/v1/group-bridge'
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
            { type: 'function', id: 'call-' + name, function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
    usage: { completion_tokens: 3, prompt_tokens: 4 },
  })
}
function focusReply(sessions: object[], globalNotes: string[] = ['global note'], defer: string[] = []) {
  return answer(JSON.stringify({ globalNotes, defer, sessions }))
}
function setup(options: { role?: 'participant' | 'observer'; env?: Record<string, string | undefined>; manualClose?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'group-rt-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = new InMemoryGroupBridge({ id: 'Rio', name: 'Rio' }, { now: () => 100, role: options.role })
  const group = bridge.create('Team', ['bob', 'owner'])
  const models: (Response | Promise<Response>)[] = []
  const requests: string[] = []
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const textUrl = String(url)
    if (!textUrl.startsWith(base)) {
      if (init?.body) requests.push(String(init.body))
      const next = models.shift()
      if (!next) throw Error('UNEXPECTED_MODEL ' + textUrl)
      return next
    }
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret' })
    const parsed = new URL(textUrl)
    const path = parsed.pathname.slice(new URL(base).pathname.length)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    if (path === '/pending' && method === 'GET') return Response.json(bridge.pending())
    if (path === '/groups' && method === 'POST')
      return Response.json(bridge.create(String(body.title), body.members as string[]))
    const match = /^\/groups\/([^/]+)\/(members|messages)$/u.exec(path)
    if (match) {
      const id = decodeURIComponent(match[1]!)
      if (match[2] === 'members' && method === 'GET') return Response.json(bridge.members(id))
      if (match[2] === 'members' && method === 'POST')
        return Response.json(bridge.add(id, String(body.member)))
      if (match[2] === 'messages' && method === 'POST')
        return Response.json(bridge.send(id, String(body.text)))
      if (match[2] === 'messages' && method === 'GET')
        return Response.json(bridge.read(id, parsed.searchParams.get('before') ?? undefined))
    }
    throw Error('UNKNOWN_GROUP_ROUTE ' + method + ' ' + path)
  })
  const env = {
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_GROUP_BRIDGE_URL: base,
    FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 'secret',
    FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Rio',
    FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000',
    ...options.env,
  }
  const rt = client.openRuntime(dir, env, transport as unknown as typeof fetch)
  if (!options.manualClose) onTestFinished(() => rt.close())
  async function seed() {
    models.push(answer('seed'))
    await rt.submit({ name: 'Rio', session: 'desk', id: 'seed', identity, model, cwd: dir, message: 'hello' })
  }
  return { dir, bridge, group, models, requests, transport, rt, seed }
}
async function groupRow(rt: ReturnType<typeof setup>['rt'], session: string, count = 1) {
  return vi.waitFor(() => {
    const rows = rt.recent('Rio').filter((entry) => entry.session === session)
    expect(rows.length).toBe(count)
    return rows
  })
}

test('lifecycle runs subconscious focus then group turn, group:<id> tools broadcast and plain text does not', async () => {
  const { dir, bridge, group, models, requests, rt, seed } = setup()
  await seed()
  const memoryDb = new DatabaseSync(join(dir, '.friday', 'being', 'memory.sqlite'))
  try {
    const person = openBeing(memoryDb, {
      scope: { tenant: 'local', owner: 'self', id: 'Rio' },
      identity,
      now: () => 1,
    })
    person.record({
      id: 'note',
      event: 'note',
      source: 'note',
      label: 'group-topic',
      detail: 'remember the group',
      expected: 0,
      status: 'claim',
    })
  } finally {
    memoryDb.close()
  }
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', senderName: 'Bob', senderKind: 'human', text: '大家好' })
  models.push(
    focusReply([{ session, priority: 2, summary: 'focus summary', suggestion: 'reply', memories: ['m'] }]),
    tool('group_read', { group: 'group:' + group.id, before: '' }),
    tool('group_send', { group: 'group:' + group.id, text: 'Hello everyone' }),
    answer('plain assistant text'),
  )
  await rt.groupPoll()
  const rows = await groupRow(rt, session)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'plain assistant text',
    }),
  )
  const messages = bridge.read(group.id, '').messages
  expect(messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ senderId: 'Rio', text: 'Hello everyone' })]),
  )
  expect(messages.some((message) => message.text === 'plain assistant text')).toBe(false)
  expect(requests.some((body) => body.includes('group id = ' + group.id))).toBe(true)
  expect(requests.some((body) => body.includes('focus summary'))).toBe(true)
  expect(requests.some((body) => body.includes('global note'))).toBe(true)
  expect(requests.some((body) => body.includes('group-topic'))).toBe(true)
  const summary = rt.sessions.list('Rio').find((entry) => entry.id === session)!
  expect(summary).toMatchObject({ kind: 'group', title: 'Team' })
  expect(summary.participants.map((actor) => actor.id)).toEqual(['Rio', 'bob'])
  expect(summary.members).toEqual(expect.arrayContaining([{ actorId: 'owner', role: 'observer' }]))
  const before = rt.recent('Rio').length
  await rt.groupPoll()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(rt.recent('Rio').length).toBe(before)
  bridge.receive(group.id, { senderId: 'bob', text: 'second message' })
  models.push(
    focusReply([{ session, priority: 2, summary: 'second focus', suggestion: 'reply', memories: [] }]),
    answer('second handled'),
  )
  await rt.groupPoll()
  const secondRows = await groupRow(rt, session, 2)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(secondRows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'second handled',
    }),
  )
})

test('@Being mention takes the urgent fast path without subconscious', async () => {
  const { bridge, group, models, rt, seed } = setup()
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: '@Rio urgent', mentions: ['Rio'] })
  models.push(tool('group_send', { group: group.id, text: 'urgent reply' }), answer('urgent done'))
  await rt.groupPoll()
  const rows = await groupRow(rt, session)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'urgent done',
    }),
  )
  expect(bridge.read(group.id, '').messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ senderId: 'Rio', text: 'urgent reply' })]),
  )
  expect(models).toEqual([])
})

test('group turn may choose not to reply and assistant text is not broadcast', async () => {
  const { bridge, group, models, rt, seed } = setup()
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'anyone?' })
  models.push(
    focusReply([{ session, priority: 1, summary: 'skip', suggestion: 'no reply', memories: [] }]),
    answer('I will not reply'),
  )
  await rt.groupPoll()
  const rows = await groupRow(rt, session)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'I will not reply',
    }),
  )
  expect(bridge.read(group.id, '').messages.map((message) => message.text)).toEqual(['anyone?'])
  expect(bridge.pending()).toEqual([])
  const before = rt.recent('Rio').length
  await rt.groupPoll()
  expect(rt.recent('Rio').length).toBe(before)
})

test('subconscious failures and timeouts fall back to deterministic focus', async () => {
  const { bridge, group, models, rt, seed } = setup({ env: { FRIDAY_BEING_FOCUS_TIMEOUT_MS: '10' } })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'first' })
  models.push(answer('not json'), answer('fallback handled'))
  await rt.groupPoll()
  let rows = await groupRow(rt, session)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'fallback handled',
    }),
  )
  bridge.receive(group.id, { senderId: 'bob', text: 'second' })
  models.push(new Promise<Response>(() => {}), answer('timeout handled'))
  await rt.groupPoll()
  rows = await groupRow(rt, session, 2)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'timeout handled',
    }),
  )
})

test('lifecycle loop starts automatically, does not duplicate and stops on close', async () => {
  const { bridge, group, models, requests, rt, seed } = setup({
    env: { FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '10' },
    manualClose: true,
  })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'auto hello' })
  models.push(
    focusReply([{ session, priority: 1, summary: 'auto', suggestion: 'reply', memories: [] }]),
    answer('auto reply'),
  )
  const rows = await groupRow(rt, session)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'auto reply',
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toHaveLength(1)
  const before = requests.length
  await rt.close()
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(requests.length).toBe(before)
  await rt.groupPoll()
})

test('concurrent lifecycle ticks are single-flight and observer never wakes', async () => {
  const { bridge, group, models, rt, seed } = setup()
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'single' })
  models.push(
    focusReply([{ session, priority: 1, summary: 'single', suggestion: 'reply', memories: [] }]),
    answer('single done'),
  )
  await Promise.all([rt.groupPoll(), rt.groupPoll()])
  const rows = await groupRow(rt, session)
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'single done',
    }),
  )
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toHaveLength(1)
  const observer = setup({ role: 'observer' })
  await observer.seed()
  observer.bridge.receive(observer.group.id, { senderId: 'bob', text: '@Rio hello' })
  await observer.rt.groupPoll()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(observer.rt.recent('Rio').filter((entry) => entry.session === 'group:' + observer.group.id)).toEqual([])
  expect(observer.models).toEqual([])
})

test('lifecycle skips while a turn is active and failed wake keeps unread messages', async () => {
  const busy = setup()
  await busy.seed()
  let release!: (response: Response) => void
  const gate = new Promise<Response>((resolve) => {
    release = resolve
  })
  busy.models.push(gate)
  const activeTask = busy.rt.submit({ name: 'Rio', session: 'desk', id: 'busy', identity, model, cwd: busy.dir, message: 'hold' })
  await vi.waitFor(() => expect(busy.rt.busy()).toBe(true))
  busy.bridge.receive(busy.group.id, { senderId: 'bob', text: 'wait' })
  await busy.rt.groupPoll()
  expect(busy.rt.recent('Rio').filter((entry) => entry.session === 'group:' + busy.group.id)).toEqual([])
  release(answer('done'))
  await activeTask

  const failed = setup({ manualClose: true })
  failed.bridge.receive(failed.group.id, { senderId: 'bob', text: 'retry me' })
  const lib = client.openLibrary(failed.dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' })
  try {
    lib.open(identity, model)
  } finally {
    lib.close()
  }
  await failed.rt.groupPoll()
  await failed.rt.groupPoll()
  const rows = failed.rt.recent('Rio').filter((entry) => entry.session === 'group:' + failed.group.id)
  expect(rows).toHaveLength(1)
  expect(failed.rt.read({ name: 'Rio', session: 'group:' + failed.group.id, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({ type: 'error' })
  expect(failed.bridge.pending()).toHaveLength(1)
  await failed.rt.close()
})

test('lifecycle polling handles missing bridge, empty library, default being and unknown target', async () => {
  const noBridge = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_URL: '' }, manualClose: true })
  await noBridge.rt.groupPoll()
  await noBridge.rt.close()
  await noBridge.rt.groupPoll()
  const empty = setup({
    env: { FRIDAY_BEING_GROUP_BRIDGE_BEING: undefined, FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: undefined },
  })
  await empty.rt.groupPoll()
  await empty.seed()
  await empty.rt.groupPoll()
  const unknown = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Ghost' } })
  await unknown.seed()
  await unknown.rt.groupPoll()
  const noToken = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_TOKEN: '' } })
  await noToken.rt.groupPoll()
})
