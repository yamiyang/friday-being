import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer, request as httpRequest } from 'node:http'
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
function focusReply(
  sessions: object[],
  globalNotes: string[] = ['global note'],
  defer: string[] = [],
) {
  return answer(JSON.stringify({ globalNotes, defer, sessions }))
}
function slice(session: string, summary: string, extra: object = {}) {
  return { session, priority: 1, summary, suggestion: 'reply', memories: [], ...extra }
}

function setup(options: {
  role?: 'participant' | 'observer'
  env?: Record<string, string | undefined>
  manualClose?: boolean
  pendingFailures?: number
  readFailures?: number
  adapter?: client.ChannelAdapter
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'group-rt-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = new InMemoryGroupBridge({ id: 'Rio', name: 'Rio' }, { now: () => 100, role: options.role })
  const group = bridge.create('Team', ['bob', 'owner'])
  const models: (Response | Promise<Response> | 'hang')[] = []
  const requests: string[] = []
  let pendingFailures = options.pendingFailures ?? 0
  let readFailures = options.readFailures ?? 0
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const textUrl = String(url)
    if (!textUrl.startsWith(base)) {
      if (init?.body) requests.push(String(init.body))
      const next = models.shift()
      if (!next) throw Error('UNEXPECTED_MODEL ' + textUrl)
      if (next === 'hang')
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          )
        })
      return next
    }
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret' })
    const parsed = new URL(textUrl)
    const path = parsed.pathname.slice(new URL(base).pathname.length)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    if (path === '/pending' && method === 'GET') {
      if (pendingFailures > 0) {
        pendingFailures--
        return new Response('busy', { status: 503 })
      }
      return Response.json(bridge.pending())
    }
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
      if (match[2] === 'messages' && method === 'GET') {
        if (readFailures > 0) {
          readFailures--
          return new Response('busy', { status: 500 })
        }
        return Response.json(bridge.read(id, parsed.searchParams.get('before') ?? undefined))
      }
    }
    throw Error('UNKNOWN_GROUP_ROUTE ' + method + ' ' + path)
  })
  const env = {
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_GROUP_BRIDGE_URL: base,
    FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 'secret',
    FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Rio',
    FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000',
    FRIDAY_BEING_GROUP_POLL_MS: '60000',
    ...options.env,
  }
  let now = 1_000_000
  const rt = client.openRuntime(
    dir,
    env,
    transport as unknown as typeof fetch,
    options.adapter,
    undefined,
    { now: () => now },
  )
  if (!options.manualClose) onTestFinished(() => rt.close())
  async function seed() {
    models.push(answer('seed'))
    await rt.submit({ name: 'Rio', session: 'desk', id: 'seed', identity, model, cwd: dir, message: 'hello' })
  }
  return {
    dir,
    env,
    bridge,
    group,
    models,
    requests,
    transport,
    rt,
    seed,
    advance: (ms: number) => {
      now += ms
    },
  }
}
async function groupRows(rt: ReturnType<typeof setup>['rt'], session: string, count = 1) {
  return vi.waitFor(() => {
    const rows = rt.recent('Rio').filter((entry) => entry.session === session)
    expect(rows.length).toBe(count)
    return rows
  })
}
function replyDone(rt: ReturnType<typeof setup>['rt'], session: string, id: string) {
  return rt.read({ name: 'Rio', session, id }, 0)?.reply
}

test('poll discovers without waking; subconscious schedules nextCheckAt; due turn broadcasts with group:<id> tools', async () => {
  const { dir, bridge, group, models, requests, rt, seed, advance } = setup()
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
    focusReply([slice(session, 'focus summary', { pollAfterMs: 30000 })], ['global note']),
  )
  await rt.lifecycleTick()
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  expect(requests.some((body) => body.includes('subconscious focus pass'))).toBe(true)
  expect(requests.some((body) => body.includes('group-topic'))).toBe(true)
  const focus = rt.lifecycleFocus('Rio')!
  expect(focus).toMatchObject({
    version: 1,
    revision: 1,
    updatedAt: 1_000_000,
    expiresAt: 1_300_000,
    globalNotes: ['global note'],
    defer: [],
  })
  expect(focus.fingerprint).toEqual(expect.any(String))
  expect(focus.sessions[0]).toMatchObject({
    session,
    summary: 'focus summary',
    pollAfterMs: 30000,
    nextCheckAt: 1_030_000,
    scores: { interest: 0.5, saturation: 0.1, relevance: 0.5 },
  })
  const scheduled = rt.lifecycleStatus('Rio')
  expect(scheduled.now).toBe(1_000_000)
  expect(scheduled.focus.map((entry) => entry.being)).toEqual(['Rio'])
  expect(scheduled.focus[0]!.focus).toMatchObject({ revision: 1 })
  const scheduledTypes = scheduled.events.map((event) => event.type)
  expect(scheduledTypes).toEqual(
    expect.arrayContaining([
      'subconscious.start',
      'subconscious.end',
      'focus.save',
      'session.score',
      'session.nextCheckAt',
      'wake.' + 'skip',
    ]),
  )
  expect(scheduled.events.find((event) => event.type === 'subconscious.end')?.data).toMatchObject({ source: 'model', sessions: 1 })
  expect(scheduled.events.find((event) => event.type === 'wake.' + 'skip')?.data).toMatchObject({ reason: 'nextCheckAt', nextCheckAt: 1_030_000 })
  expect(scheduled.events.every((event) => event.being === 'Rio' && typeof event.at === 'number')).toBe(true)
  const focusCalls = requests.length
  await rt.lifecycleTick()
  expect(requests.length).toBe(focusCalls)
  advance(29999)
  await rt.lifecycleTick()
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  expect(requests.length).toBe(focusCalls)
  advance(1)
  models.push(
    tool('group_read', { group: 'group:' + group.id, before: '' }),
    tool('group_send', { group: 'group:' + group.id, text: 'Hello everyone' }),
    answer('plain assistant text'),
  )
  await rt.lifecycleTick()
  const rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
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
  expect(requests.some((body) => body.includes('global note'))).toBe(true)
  const doneStatus = rt.lifecycleStatus()
  const doneTypes = doneStatus.events.map((event) => event.type)
  expect(doneTypes).toEqual(
    expect.arrayContaining([
      'wake.enqueue',
      'turn.start',
      'turn.end',
      'group.read',
      'group.send',
      'markRead',
    ]),
  )
  expect(doneStatus.events.find((event) => event.type === 'markRead')?.data).toMatchObject({ result: 'ok' })
  expect(doneStatus.events.find((event) => event.type === 'group.send')?.data).toMatchObject({ text: 'Hello everyone' })
  expect(doneStatus.events.find((event) => event.type === 'turn.start')?.turn).toEqual(expect.any(String))
  const summary = rt.sessions.list('Rio').find((entry) => entry.id === session)!
  expect(summary).toMatchObject({ kind: 'group', title: 'Team' })
  expect(summary.participants.map((actor) => actor.id)).toEqual(['Rio', 'bob'])
  expect(summary.members).toEqual(expect.arrayContaining([{ actorId: 'owner', role: 'observer' }]))
  expect(bridge.pending()).toEqual([])
  const before = rt.recent('Rio').length
  await rt.groupPoll()
  await rt.lifecycleTick()
  expect(rt.recent('Rio').length).toBe(before)
  advance(400000)
  const expired = rt.lifecycleStatus('Rio')
  expect(expired.focus[0]!.focus).toBeNull()
})

test('@Being urgent poll wakes immediately without subconscious and lifecycle poll/tick do not duplicate', async () => {
  const auto = setup({ env: { FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '10' } })
  await auto.seed()
  const session = 'group:' + auto.group.id
  auto.bridge.receive(auto.group.id, { senderId: 'bob', text: '@Rio urgent', mentions: ['Rio'] })
  auto.models.push(tool('group_send', { group: auto.group.id, text: 'urgent reply' }), answer('urgent done'))
  const autoRows = await groupRows(auto.rt, session)
  await vi.waitFor(() =>
    expect(replyDone(auto.rt, session, String(autoRows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'urgent done',
    }),
  )
  expect(auto.requests.some((body) => body.includes('subconscious focus pass'))).toBe(false)
  expect(auto.bridge.read(auto.group.id, '').messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ senderId: 'Rio', text: 'urgent reply' })]),
  )
  expect(auto.models).toEqual([])

  const concurrent = setup()
  await concurrent.seed()
  const concurrentSession = 'group:' + concurrent.group.id
  concurrent.bridge.receive(concurrent.group.id, { senderId: 'bob', text: '@Rio again', mentions: ['Rio'] })
  concurrent.models.push(tool('group_send', { group: concurrent.group.id, text: 'one reply' }), answer('once'))
  await Promise.all([concurrent.rt.groupPoll(), concurrent.rt.groupPoll(), concurrent.rt.lifecycleTick()])
  const rows = await groupRows(concurrent.rt, concurrentSession)
  await vi.waitFor(() =>
    expect(replyDone(concurrent.rt, concurrentSession, String(rows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'once',
    }),
  )
  expect(concurrent.rt.recent('Rio').filter((entry) => entry.session === concurrentSession)).toHaveLength(1)
  expect(concurrent.models).toEqual([])
})

test('group turn may choose not to reply; consecutive messages stay in transcript without duplicate broadcasts', async () => {
  const { bridge, group, models, rt, seed, advance } = setup()
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'anyone?' })
  bridge.receive(group.id, { senderId: 'bob', text: 'also me' })
  models.push(focusReply([slice(session, 'skip')]), answer('I will not reply'))
  await rt.lifecycleTick()
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  advance(120000)
  await rt.lifecycleTick()
  const rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'I will not reply',
    }),
  )
  expect(bridge.read(group.id, '').messages.map((message) => message.text)).toEqual(['anyone?', 'also me'])
  expect(rt.sessions.read('Rio', session).map((message) => message.text)).toEqual(
    expect.arrayContaining(['anyone?', 'also me', 'I will not reply']),
  )
  expect(bridge.pending()).toEqual([])
  const before = rt.recent('Rio').length
  await rt.lifecycleTick()
  expect(rt.recent('Rio').length).toBe(before)
})

test('subconscious failures and timeouts fall back to deterministic focus', async () => {
  const { bridge, group, models, rt, seed, advance } = setup({ env: { FRIDAY_BEING_FOCUS_TIMEOUT_MS: '10' } })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'first' })
  models.push(answer('not json'))
  await rt.lifecycleTick()
  advance(120000)
  models.push(answer('fallback handled'))
  await rt.lifecycleTick()
  let rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'fallback handled',
    }),
  )
  bridge.receive(group.id, { senderId: 'bob', text: 'second' })
  models.push(new Promise<Response>(() => {}))
  await rt.lifecycleTick()
  advance(120000)
  models.push(answer('timeout handled'))
  await rt.lifecycleTick()
  rows = await groupRows(rt, session, 2)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'timeout handled',
    }),
  )
})

test('lifecycle loop starts automatically and processes when nextCheckAt is due', async () => {
  const { bridge, group, models, requests, rt, seed, advance } = setup({
    env: { FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '10' },
    manualClose: true,
  })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'auto hello' })
  models.push(focusReply([slice(session, 'auto')]), answer('auto reply'))
  await vi.waitFor(() =>
    expect(requests.some((body) => body.includes('subconscious focus pass'))).toBe(true),
  )
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  advance(120000)
  const rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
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
  await rt.lifecycleTick()
})

test('concurrent lifecycle ticks are single-flight and observer never wakes', async () => {
  const { bridge, group, models, rt, seed, advance } = setup()
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'single' })
  models.push(focusReply([slice(session, 'single')]))
  await rt.lifecycleTick()
  advance(120000)
  models.push(answer('single done'))
  await Promise.all([rt.lifecycleTick(), rt.lifecycleTick()])
  const rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'single done',
    }),
  )
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toHaveLength(1)
  const observer = setup({ role: 'observer' })
  await observer.seed()
  observer.bridge.receive(observer.group.id, { senderId: 'bob', text: '@Rio hello', mentions: ['Rio'] })
  await observer.rt.groupPoll()
  await observer.rt.lifecycleTick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(observer.rt.recent('Rio').filter((entry) => entry.session === 'group:' + observer.group.id)).toEqual([])
  expect(observer.models).toEqual([])
})

test('active turn skips poll/tick and keeps unread pending for retry without BUSY loss', async () => {
  const { bridge, group, models, rt, seed, advance } = setup()
  await seed()
  let release!: (response: Response) => void
  const gate = new Promise<Response>((resolve) => {
    release = resolve
  })
  models.push(gate)
  const activeTask = rt.submit({ name: 'Rio', session: 'desk', id: 'busy', identity, model, cwd: join(), message: 'hold' })
  await vi.waitFor(() => expect(rt.busy()).toBe(true))
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'wait' })
  await rt.groupPoll()
  await rt.lifecycleTick()
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  expect(bridge.pending()).toHaveLength(1)
  release(answer('done'))
  await activeTask
  models.push(focusReply([slice(session, 'after busy')]))
  await rt.lifecycleTick()
  expect(bridge.pending()).toHaveLength(1)
  advance(120000)
  models.push(answer('after busy'))
  await rt.lifecycleTick()
  const rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
      type: 'done',
      output: 'after busy',
    }),
  )
  expect(bridge.pending()).toEqual([])
})

test('failed wake keeps unread and restart recovers from persisted focus', async () => {
  const failed = setup({ manualClose: true })
  failed.bridge.receive(failed.group.id, { senderId: 'bob', text: 'retry me' })
  const lib = client.openLibrary(failed.dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' })
  try {
    lib.open(identity, model)
  } finally {
    lib.close()
  }
  await failed.rt.lifecycleTick()
  failed.advance(120000)
  await failed.rt.lifecycleTick()
  const rows = failed.rt.recent('Rio').filter((entry) => entry.session === 'group:' + failed.group.id)
  expect(rows).toHaveLength(1)
  expect(failed.rt.read({ name: 'Rio', session: 'group:' + failed.group.id, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({ type: 'error' })
  expect(failed.bridge.pending()).toHaveLength(1)
  await failed.rt.close()
  let now = 1_000_000 + 120000
  const restarted = client.openRuntime(
    failed.dir,
    failed.env,
    failed.transport as unknown as typeof fetch,
    undefined,
    undefined,
    { now: () => now },
  )
  onTestFinished(() => restarted.close())
  failed.models.push(answer('seed restart'), answer('recovered after restart'))
  await restarted.submit({ name: 'Rio', session: 'desk', id: 'restart-seed', identity, model, cwd: failed.dir, message: 'hello' })
  await restarted.lifecycleTick()
  await vi.waitFor(() => {
    const restartedRows = restarted.recent('Rio').filter((entry) => entry.session === 'group:' + failed.group.id)
    expect(restartedRows.length).toBe(2)
    expect(restarted.read({ name: 'Rio', session: 'group:' + failed.group.id, id: String(restartedRows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'recovered after restart',
    })
  })
  expect(failed.bridge.pending()).toEqual([])
  now += 1
})

test('nextCheckAt persists across restart and cached focus is reused', async () => {
  const first = setup({ manualClose: true })
  await first.seed()
  const session = 'group:' + first.group.id
  first.bridge.receive(first.group.id, { senderId: 'bob', text: 'persist schedule' })
  first.models.push(focusReply([slice(session, 'persisted', { pollAfterMs: 60000 })]))
  await first.rt.lifecycleTick()
  expect(first.requests.some((body) => body.includes('subconscious focus pass'))).toBe(true)
  expect(first.rt.lifecycleFocus('Rio')!.sessions[0]).toMatchObject({ summary: 'persisted', nextCheckAt: 1_060_000 })
  expect(first.rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  await first.rt.close()
  let now = 1_000_000
  const restarted = client.openRuntime(
    first.dir,
    first.env,
    first.transport as unknown as typeof fetch,
    undefined,
    undefined,
    { now: () => now },
  )
  onTestFinished(() => restarted.close())
  first.models.push(answer('seed restarted'))
  await restarted.submit({ name: 'Rio', session: 'desk', id: 'restart-seed', identity, model, cwd: first.dir, message: 'hello' })
  const focusCalls = first.requests.length
  expect(restarted.lifecycleFocus('Rio')!.sessions[0]).toMatchObject({ summary: 'persisted', nextCheckAt: 1_060_000 })
  await restarted.lifecycleTick()
  expect(first.requests.length).toBe(focusCalls)
  expect(restarted.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  now += 59999
  await restarted.lifecycleTick()
  expect(restarted.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  expect(first.requests.length).toBe(focusCalls)
  now += 1
  first.models.push(answer('after restart due'))
  await restarted.lifecycleTick()
  const rows = await vi.waitFor(() => {
    const found = restarted.recent('Rio').filter((entry) => entry.session === session)
    expect(found.length).toBe(1)
    return found
  })
  await vi.waitFor(() =>
    expect(restarted.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'after restart due',
    }),
  )
  expect(first.requests.length).toBe(focusCalls + 1)
  expect(first.bridge.pending()).toEqual([])
})

test('lifecycle recovers from pending failures and database locks without losing messages', async () => {
  const failing = setup({ pendingFailures: 1 })
  await failing.seed()
  const session = 'group:' + failing.group.id
  failing.bridge.receive(failing.group.id, { senderId: 'bob', text: 'after failure' })
  await failing.rt.groupPoll()
  expect(failing.rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  expect(failing.rt.lifecycleStatus('Rio').events.find((event) => event.type === 'pending.error')?.data).toMatchObject({ failures: 1 })
  await failing.rt.lifecycleTick()
  expect(failing.rt.lifecycleStatus('Rio').events.find((event) => event.type === 'wake.backoff')).toBeDefined()
  failing.advance(2000)
  failing.models.push(focusReply([slice(session, 'recovered')]))
  await failing.rt.lifecycleTick()
  failing.advance(120000)
  failing.models.push(answer('recovered from poll error'))
  await failing.rt.lifecycleTick()
  const recovered = await groupRows(failing.rt, session)
  await vi.waitFor(() =>
    expect(replyDone(failing.rt, session, String(recovered[0]!.id))).toMatchObject({
      type: 'done',
      output: 'recovered from poll error',
    }),
  )

  const locked = setup()
  await locked.seed()
  const lockedSession = 'group:' + locked.group.id
  locked.bridge.receive(locked.group.id, { senderId: 'bob', text: 'locked' })
  const lock = new DatabaseSync(join(locked.dir, '.friday', 'being', 'memory.sqlite'))
  lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;')
  try {
    await locked.rt.lifecycleTick()
  } finally {
    lock.exec('ROLLBACK')
    lock.close()
  }
  expect(locked.rt.recent('Rio').filter((entry) => entry.session === lockedSession)).toEqual([])
  expect(locked.bridge.pending()).toHaveLength(1)
  locked.advance(2000)
  locked.models.push(focusReply([slice(lockedSession, 'unlocked')]))
  await locked.rt.lifecycleTick()
  locked.advance(120000)
  locked.models.push(answer('recovered from lock'))
  await locked.rt.lifecycleTick()
  const unlocked = await groupRows(locked.rt, lockedSession)
  await vi.waitFor(() =>
    expect(replyDone(locked.rt, lockedSession, String(unlocked[0]!.id))).toMatchObject({
      type: 'done',
      output: 'recovered from lock',
    }),
  )
}, 15000)

test('polling handles missing bridge, empty library, default being and unknown target', async () => {
  const noBridge = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_URL: '' }, manualClose: true })
  await noBridge.rt.groupPoll()
  await noBridge.rt.lifecycleTick()
  await noBridge.rt.close()
  await noBridge.rt.groupPoll()
  await noBridge.rt.lifecycleTick()
  const empty = setup({
    env: {
      FRIDAY_BEING_GROUP_BRIDGE_BEING: undefined,
      FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: undefined,
      FRIDAY_BEING_GROUP_POLL_MS: undefined,
    },
  })
  await empty.rt.groupPoll()
  await empty.rt.lifecycleTick()
  await empty.seed()
  await empty.rt.groupPoll()
  await empty.rt.lifecycleTick()
  const unknown = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Ghost' } })
  await unknown.seed()
  await unknown.rt.groupPoll()
  await unknown.rt.lifecycleTick()
  const noToken = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_TOKEN: '' } })
  await noToken.rt.groupPoll()
  await noToken.rt.lifecycleTick()
})

class ChatFake {
  groups = new Map<string, { id: string; title: string; members: { id: string; name: string; kind: 'human' | 'agent'; role: 'participant' | 'observer' }[] }>()
  messages = new Map<string, { id: string; group: string; senderId: string; senderName: string; senderKind: 'human' | 'agent'; text: string; at: number; mentions?: string[] }[]>()
  reads = new Map<string, number>()
  headers = new Set<string>()
  seq = 0
  addGroup(id: string, title: string, members: { id: string; role: 'participant' | 'observer' }[]) {
    this.groups.set(id, {
      id,
      title,
      members: members.map((member) => ({
        id: member.id,
        name: member.id === 'owner' ? 'Owner' : member.id,
        kind: member.id === 'owner' ? 'human' : 'agent',
        role: member.role,
      })),
    })
    this.messages.set(id, [])
  }
  receive(group: string, input: { senderId: string; text: string; mentions?: string[] }) {
    const message = {
      id: 'm' + ++this.seq,
      group,
      senderId: input.senderId,
      senderName: input.senderId,
      senderKind: 'agent' as const,
      text: input.text,
      at: 100,
      ...(input.mentions ? { mentions: input.mentions } : {}),
    }
    this.messages.get(group)!.push(message)
    return message
  }
  pending(being: string) {
    const result = []
    for (const info of this.groups.values()) {
      const self = info.members.find((member) => member.id === being)
      if (!self || self.role === 'observer') continue
      const all = this.messages.get(info.id)!
      const unread = all.slice(this.reads.get(being + ':' + info.id) ?? 0).filter((message) => message.senderId !== being)
      if (!unread.length) continue
      result.push({
        group: info,
        messages: unread,
        unread: unread.length,
        mentionsSelf: unread.some(
          (message) => message.mentions?.includes(being) || message.text.includes('@' + being),
        ),
      })
    }
    return result
  }
  send(being: string, group: string, text: string) {
    return this.receive(group, { senderId: being, text })
  }
  read(being: string, group: string) {
    const all = this.messages.get(group)!
    this.reads.set(being + ':' + group, all.length)
    return { group: this.groups.get(group)!, messages: all.slice(-4), nextBefore: null }
  }
}

function setupMulti(options: { extraMembers?: { id: string; role: 'participant' | 'observer' }[]; failingBeing?: string; hangingBeing?: string; timeoutMs?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'multi-rt-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const fake = new ChatFake()
  fake.addGroup('g1', '读书会', [
    { id: 'Rio', role: 'participant' },
    { id: 'Nova', role: 'participant' },
    { id: 'Third', role: 'observer' },
    { id: 'bob', role: 'participant' },
    { id: 'owner', role: 'observer' },
    ...(options.extraMembers ?? []),
  ])
  const models: (Response | Promise<Response>)[] = []
  const requests: string[] = []
  const pendingCalls: Record<string, number> = {}
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const textUrl = String(url)
    if (!textUrl.startsWith(base)) {
      if (init?.body) requests.push(String(init.body))
      const next = models.shift()
      if (!next) throw Error('UNEXPECTED_MODEL ' + textUrl)
      return next
    }
    const headers = (init?.headers ?? {}) as Record<string, string>
    expect(headers.Authorization).toBe('Bearer secret')
    const parsed = new URL(textUrl)
    const being = parsed.searchParams.get('being')
    expect(being).toBeTruthy()
    fake.headers.add(being!)
    const path = parsed.pathname.slice(new URL(base).pathname.length)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    if (path === '/pending' && method === 'GET') {
      pendingCalls[being!] = (pendingCalls[being!] ?? 0) + 1
      if (options.hangingBeing === being) return new Promise<Response>(() => {})
      if (options.failingBeing === being) return new Response('failed', { status: 500 })
      return Response.json(fake.pending(being!))
    }
    const match = /^\/groups\/([^/]+)\/(members|messages)$/u.exec(path)
    if (match) {
      const id = decodeURIComponent(match[1]!)
      if (match[2] === 'members' && method === 'GET') return Response.json(fake.groups.get(id)!)
      if (match[2] === 'messages' && method === 'POST')
        return Response.json(fake.send(being!, id, String(body.text)))
      if (match[2] === 'messages' && method === 'GET')
        return Response.json(fake.read(being!, id))
    }
    throw Error('UNKNOWN_GROUP_ROUTE ' + method + ' ' + path)
  })
  const env = {
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_GROUP_BRIDGE_URL: base,
    FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 'secret',
    FRIDAY_BEING_GROUP_BRIDGE_BEINGS: '*',
    FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000',
    FRIDAY_BEING_GROUP_BRIDGE_TIMEOUT_MS: options.timeoutMs ?? '100',
  }
  let now = 1_000_000
  const rt = client.openRuntime(
    dir,
    env,
    transport as unknown as typeof fetch,
    undefined,
    undefined,
    { now: () => now },
  )
  onTestFinished(() => rt.close())
  async function seedBeing(name: string) {
    models.push(answer('seed ' + name))
    await rt.submit({
      name,
      session: 'desk',
      id: 'seed-' + name,
      identity: { ...identity, name },
      model,
      cwd: dir,
      message: 'hello',
    })
  }
  return {
    dir,
    fake,
    models,
    requests,
    pendingCalls,
    rt,
    seedBeing,
    advance: (ms: number) => {
      now += ms
    },
  }
}

test('multiple local Beings get their own pending, focus slice and reply choice', async () => {
  const { fake, models, requests, rt, seedBeing, advance } = setupMulti()
  await seedBeing('Rio')
  await seedBeing('Nova')
  await seedBeing('Third')
  fake.receive('g1', { senderId: 'bob', text: '大家好' })
  models.push(
    focusReply([slice('group:g1', 'rio focus')], ['rio global']),
    focusReply([slice('group:g1', 'nova focus')], ['nova global']),
  )
  await rt.lifecycleTick()
  expect(rt.recent('Rio').filter((row) => row.session === 'group:g1')).toEqual([])
  expect(rt.recent('Nova').filter((row) => row.session === 'group:g1')).toEqual([])
  advance(120000)
  models.push(
    tool('group_send', { group: 'group:g1', text: 'Rio reply' }),
    answer('Rio assistant text'),
    answer('Nova stays silent'),
  )
  await rt.lifecycleTick()
  await vi.waitFor(() => {
    const rio = rt.recent('Rio').filter((row) => row.session === 'group:g1')
    const nova = rt.recent('Nova').filter((row) => row.session === 'group:g1')
    expect(rio).toHaveLength(1)
    expect(nova).toHaveLength(1)
    expect(rt.read({ name: 'Rio', session: 'group:g1', id: String(rio[0]!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'Rio assistant text' })
    expect(rt.read({ name: 'Nova', session: 'group:g1', id: String(nova[0]!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'Nova stays silent' })
  })
  expect(fake.headers).toEqual(new Set(['Rio', 'Nova', 'Third']))
  expect(fake.messages.get('g1')!.map((message) => [message.senderId, message.text])).toEqual(
    expect.arrayContaining([['Rio', 'Rio reply']]),
  )
  expect(fake.messages.get('g1')!.some((message) => message.text === 'Nova stays silent' || message.text === 'Rio assistant text')).toBe(false)
  const turns = requests.filter((body) => body.includes('group id = g1'))
  expect(turns).toHaveLength(3)
  expect(turns.some((body) => body.includes('rio focus') && !body.includes('nova focus'))).toBe(true)
  expect(turns.some((body) => body.includes('nova focus') && !body.includes('rio focus'))).toBe(true)
  expect(rt.recent('Third').filter((row) => row.session === 'group:g1')).toEqual([])
  expect(fake.pending('Third')).toEqual([])
  const before = requests.length
  await rt.groupPoll()
  await rt.lifecycleTick()
  expect(requests.length).toBe(before)
})

test('@Being urgent fast path runs before other Beings normal subconscious pass', async () => {
  const { fake, models, requests, rt, seedBeing, advance } = setupMulti()
  await seedBeing('Rio')
  await seedBeing('Nova')
  fake.receive('g1', { senderId: 'bob', text: '@Nova urgent', mentions: ['Nova'] })
  expect(fake.pending('Nova')[0]!.mentionsSelf).toBe(true)
  expect(fake.pending('Rio')[0]!.mentionsSelf).toBe(false)
  models.push(
    answer('Nova urgent done'),
    focusReply([slice('group:g1', 'rio normal focus')]),
  )
  await rt.lifecycleTick()
  await vi.waitFor(() => {
    const nova = rt.recent('Nova').filter((row) => row.session === 'group:g1')
    expect(nova).toHaveLength(1)
    expect(rt.read({ name: 'Nova', session: 'group:g1', id: String(nova[0]!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'Nova urgent done' })
  })
  expect(rt.recent('Rio').filter((row) => row.session === 'group:g1')).toEqual([])
  const urgentTurn = requests.findIndex((body) => body.includes('group id = g1'))
  const normalFocus = requests.findIndex((body) => body.includes('subconscious focus pass'))
  expect(urgentTurn).toBeGreaterThanOrEqual(0)
  expect(normalFocus).toBeGreaterThan(urgentTurn)
  advance(120000)
  models.push(answer('Rio normal silent'))
  await rt.lifecycleTick()
  await vi.waitFor(() => {
    const rio = rt.recent('Rio').filter((row) => row.session === 'group:g1')
    expect(rio).toHaveLength(1)
    expect(rt.read({ name: 'Rio', session: 'group:g1', id: String(rio[0]!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'Rio normal silent' })
  })
  expect(fake.messages.get('g1')!.some((message) => message.text === 'Nova urgent done' || message.text === 'Rio normal silent')).toBe(false)
})


test('markRead failures are traced and keep unread pending', async () => {
  const { bridge, group, models, rt, seed, advance } = setup({ readFailures: 1 })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'mark read failure' })
  models.push(focusReply([slice(session, 'mark read')]))
  await rt.lifecycleTick()
  advance(120000)
  models.push(answer('done without read tool'))
  await rt.lifecycleTick()
  const rows = await groupRows(rt, session)
  await vi.waitFor(() =>
    expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({ type: 'done' }),
  )
  const events = rt.lifecycleStatus('Rio').events
  expect(events.find((event) => event.type === 'markRead')?.data).toMatchObject({ result: 'error' })
  expect(bridge.pending()).toHaveLength(1)
})


test('urgent group poll while active traces busy and keeps pending', async () => {
  const { bridge, group, models, rt, seed } = setup()
  await seed()
  let release!: (response: Response) => void
  const gate = new Promise<Response>((resolve) => {
    release = resolve
  })
  models.push(gate)
  const activeTask = rt.submit({ name: 'Rio', session: 'desk', id: 'busy-urgent', identity, model, cwd: join(), message: 'hold' })
  await vi.waitFor(() => expect(rt.busy()).toBe(true))
  bridge.receive(group.id, { senderId: 'bob', text: '@Rio busy urgent', mentions: ['Rio'] })
  await rt.groupPoll()
  expect(bridge.pending()).toHaveLength(1)
  expect(rt.lifecycleStatus('Rio').events.find((event) => event.type === 'wake.busy')?.data).toMatchObject({ reason: 'active' })
  release(answer('done'))
  await activeTask
})


test('non-ASCII Being name uses encoded query and stale pending is reconciled without blocking', async () => {
  const { fake, models, requests, rt, seedBeing, advance } = setupMulti({
    extraMembers: [{ id: 'Frija 高手', role: 'participant' }],
  })
  await seedBeing('Frija 高手')
  fake.receive('g1', { senderId: 'bob', text: '电影会 ???' })
  models.push(focusReply([slice('group:g1', 'frija focus')]))
  await rt.lifecycleTick()
  expect(fake.headers).toContain('Frija 高手')
  expect(requests.some((body) => body.includes('subconscious focus pass'))).toBe(true)
  expect(rt.lifecycleFocus('Frija 高手')!.sessions[0]).toMatchObject({ summary: 'frija focus' })
  advance(120000)
  models.push(answer('Frija reply'))
  await rt.lifecycleTick()
  const rows = await vi.waitFor(() => {
    const found = rt.recent('Frija 高手').filter((entry) => entry.session === 'group:g1')
    expect(found.length).toBe(1)
    return found
  })
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Frija 高手', session: 'group:g1', id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'Frija reply',
    }),
  )
  expect(requests.some((body) => body.includes('group id = g1'))).toBe(true)
})

test('one Being bridge failure does not block other Beings', async () => {
  const { fake, models, rt, seedBeing, advance } = setupMulti({
    extraMembers: [{ id: 'Frija 高手', role: 'participant' }],
    failingBeing: 'Frija 高手',
  })
  await seedBeing('Frija 高手')
  await seedBeing('Rio')
  fake.receive('g1', { senderId: 'bob', text: '大家好' })
  models.push(focusReply([slice('group:g1', 'rio focus')]))
  await rt.lifecycleTick()
  expect(rt.lifecycleStatus('Frija 高手').events.find((event) => event.type === 'pending.error')).toBeDefined()
  expect(fake.headers.has('Rio')).toBe(true)
  expect(rt.lifecycleStatus('Frija 高手').events.filter((event) => event.type === 'pending.error').length).toBeGreaterThanOrEqual(1)
  advance(120000)
  models.push(answer('Rio still works'))
  await rt.lifecycleTick()
  const rows = await vi.waitFor(() => {
    const found = rt.recent('Rio').filter((entry) => entry.session === 'group:g1')
    expect(found.length).toBe(1)
    return found
  })
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session: 'group:g1', id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'Rio still works',
    }),
  )
  expect(rt.recent('Frija 高手').filter((entry) => entry.session === 'group:g1')).toEqual([])
})

test('stale pending wallet is reconciled before new group and owner turns', async () => {
  const { dir, bridge, group, models, rt, seed, advance } = setup()
  await seed()
  const session = 'group:' + group.id
  const space = '["local","self","Rio"]'
  const memory = new DatabaseSync(join(dir, '.friday', 'being', 'memory.sqlite'))
  const setStale = (event: string) => {
    memory
      .prepare('INSERT INTO wallets(space,interactive,maintenance,pending) VALUES(?,?,?,?) ON CONFLICT(space) DO UPDATE SET pending=excluded.pending')
      .run(space, 1000, 1000, event)
    memory
      .prepare('INSERT INTO runs(space,event,activity,reserved,charged) VALUES(?,?,?,?,NULL) ON CONFLICT(space,event) DO UPDATE SET charged=NULL,reserved=excluded.reserved')
      .run(space, event, 'interactive', 10)
  }
  try {
    setStale('group:stale')
    bridge.receive(group.id, { senderId: 'bob', text: 'retry stale group' })
    models.push(focusReply([slice(session, 'stale group')]))
    await rt.lifecycleTick()
    const status = rt.lifecycleStatus('Rio')
    expect(status.events.find((event) => event.type === 'wake.recover')?.data).toMatchObject({
      event: 'group:stale',
      action: 'reconciled',
    })
    advance(120000)
    models.push(answer('after stale group'))
    await rt.lifecycleTick()
    const rows = await groupRows(rt, session)
    await vi.waitFor(() =>
      expect(replyDone(rt, session, String(rows[0]!.id))).toMatchObject({
        type: 'done',
        output: 'after stale group',
      }),
    )
    expect(bridge.pending()).toEqual([])
    setStale('owner:stale')
    models.push(answer('owner after stale'))
    await rt.submit({ name: 'Rio', session: 'desk', id: 'owner-new', identity, model, cwd: dir, message: 'hello again' })
    expect(rt.lifecycleStatus('Rio').events.find((event) => event.type === 'wake.recover' && (event.data as { event?: string }).event === 'owner:stale')).toBeDefined()
    const ownerRow = rt.recent('Rio').find((entry) => entry.id === 'owner-new')
    expect(ownerRow).toBeDefined()
    expect(rt.read({ name: 'Rio', session: 'desk', id: 'owner-new' }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'owner after stale',
    })
  } finally {
    memory.close()
  }
})

test('real HTTP Chat bridge accepts non-ASCII query Being and recovers stale pending', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'http-bridge-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const seen: string[] = []
  let read = false
  const groupInfo = {
    id: 'g1',
    title: '电影会',
    members: [
      { id: 'Frija 高手', name: 'Frija 高手', kind: 'agent', role: 'participant' },
      { id: 'bob', name: 'bob', kind: 'agent', role: 'participant' },
      { id: 'owner', name: 'Owner', kind: 'human', role: 'observer' },
    ],
  }
  const message = { id: 'm1', group: 'g1', senderId: 'bob', senderName: 'bob', senderKind: 'agent', text: '电影会 ???', at: 100 }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    seen.push(url.pathname + url.search)
    const being = url.searchParams.get('being')
    response.setHeader('content-type', 'application/json')
    if (being !== 'Frija 高手') {
      response.statusCode = 400
      response.end('{"error":"UNKNOWN_BEING"}')
      return
    }
    if (url.pathname.endsWith('/pending')) {
      response.end(JSON.stringify(read ? [] : [{ group: groupInfo, messages: [message], unread: 1, mentionsSelf: false }]))
      return
    }
    if (url.pathname.endsWith('/messages')) {
      if (request.method === 'GET') read = true
      response.end(JSON.stringify({ group: groupInfo, messages: [message], nextBefore: null }))
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const base = `http://127.0.0.1:${port}/local/v1/group-bridge`
  const models: (Response | Promise<Response>)[] = []
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url)
    if (target.startsWith(base)) {
      return new Promise<Response>((resolve, reject) => {
        const parsed = new URL(target)
        const outgoing = httpRequest(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname + parsed.search,
            method: init?.method ?? 'GET',
            headers: (init?.headers ?? {}) as Record<string, string>,
          },
          (incoming) => {
            let data = ''
            incoming.on('data', (chunk) => {
              data += String(chunk)
            })
            incoming.on('end', () => {
              const status = incoming.statusCode ?? 500
              resolve({
                ok: status >= 200 && status < 300,
                status,
                json: async () => JSON.parse(data),
                text: async () => data,
              } as unknown as Response)
            })
          },
        )
        outgoing.on('error', reject)
        if (init?.body) outgoing.write(String(init.body))
        outgoing.end()
      })
    }
    const next = models.shift()
    if (!next) throw Error('UNEXPECTED_MODEL ' + target)
    return next
  })
  let now = 1_000_000
  const env = {
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_GROUP_BRIDGE_URL: base,
    FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 'secret',
    FRIDAY_BEING_GROUP_BRIDGE_BEINGS: '*',
    FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000',
    FRIDAY_BEING_GROUP_POLL_MS: '60000',
  }
  const rt = client.openRuntime(dir, env, transport as unknown as typeof fetch, undefined, undefined, { now: () => now })
  onTestFinished(() => rt.close())
  const frija = { ...identity, name: 'Frija 高手' }
  models.push(answer('seed frija'))
  await rt.submit({ name: 'Frija 高手', session: 'desk', id: 'seed-frija', identity: frija, model, cwd: dir, message: 'hello' })
  const memory = new DatabaseSync(join(dir, '.friday', 'being', 'memory.sqlite'))
  try {
    const space = '["local","self","Frija 高手"]'
    memory.prepare('INSERT INTO wallets(space,interactive,maintenance,pending) VALUES(?,?,?,?) ON CONFLICT(space) DO UPDATE SET pending=excluded.pending').run(space, 1000, 1000, 'group:stale')
    memory.prepare("INSERT INTO runs(space,event,activity,reserved,charged) VALUES(?,?,?,?,NULL)").run(space, 'group:stale', 'interactive', 10)
  } finally {
    memory.close()
  }
  models.push(focusReply([slice('group:g1', 'movie focus')]))
  await rt.lifecycleTick()
  expect(seen.some((entry) => entry.includes('being=Frija%20%E9%AB%98%E6%89%8B'))).toBe(true)
  expect(rt.lifecycleFocus('Frija 高手')!.sessions[0]).toMatchObject({ summary: 'movie focus' })
  now += 120000
  models.push(answer('电影会 reply'))
  await rt.lifecycleTick()
  const rows = await vi.waitFor(() => {
    const found = rt.recent('Frija 高手').filter((entry) => entry.session === 'group:g1')
    expect(found.length).toBe(1)
    return found
  })
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Frija 高手', session: 'group:g1', id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: '电影会 reply',
    }),
  )
  const events = rt.lifecycleStatus('Frija 高手').events
  expect(events.find((event) => event.type === 'wake.recover')?.data).toMatchObject({ event: 'group:stale' })
  expect(events.find((event) => event.type === 'markRead')?.data).toMatchObject({ result: 'ok' })
  expect(events.some((event) => event.type === 'pending.error')).toBe(false)
})


test('wake errors from malformed stale pending are traced per Being and do not abort other work', async () => {
  const { dir, bridge, group, rt, seed } = setup()
  await seed()
  const session = 'group:' + group.id
  const memory = new DatabaseSync(join(dir, '.friday', 'being', 'memory.sqlite'))
  try {
    const space = '["local","self","Rio"]'
    memory.prepare('UPDATE wallets SET pending=? WHERE space=?').run('bad:stale', space)
  } finally {
    memory.close()
  }
  bridge.receive(group.id, { senderId: 'bob', text: 'normal bad stale' })
  await rt.lifecycleTick()
  expect(rt.lifecycleStatus('Rio').events.find((event) => event.type === 'wake.error' && (event.data as { urgent?: boolean }).urgent === false)).toBeDefined()
  bridge.receive(group.id, { senderId: 'bob', text: '@Rio urgent bad stale', mentions: ['Rio'] })
  await rt.lifecycleTick()
  expect(rt.lifecycleStatus('Rio').events.find((event) => event.type === 'wake.error' && (event.data as { urgent?: boolean }).urgent === true)).toBeDefined()
  await rt.groupPoll()
  expect(rt.lifecycleStatus('Rio').events.filter((event) => event.type === 'wake.error' && (event.data as { urgent?: boolean }).urgent === true).length).toBeGreaterThanOrEqual(2)
  expect(rt.recent('Rio').filter((entry) => entry.session === session)).toEqual([])
  expect(bridge.pending()).toHaveLength(1)
})


test('hanging bridge times out per Being, polls once per Being and releases lifecycleRunning', async () => {
  const { fake, models, pendingCalls, rt, seedBeing, advance } = setupMulti({
    extraMembers: [{ id: 'Frija 高手', role: 'participant' }],
    hangingBeing: 'Frija 高手',
    timeoutMs: '20',
  })
  await seedBeing('Frija 高手')
  await seedBeing('Rio')
  fake.receive('g1', { senderId: 'bob', text: '电影会 timeout' })
  models.push(focusReply([slice('group:g1', 'rio timeout focus')]))
  const started = Date.now()
  await rt.lifecycleTick()
  expect(Date.now() - started).toBeLessThan(1000)
  expect(pendingCalls['Frija 高手']).toBe(1)
  expect(pendingCalls['Rio']).toBe(1)
  expect(rt.lifecycleStatus('Frija 高手').events.find((event) => event.type === 'pending.error')?.data).toMatchObject({
    failures: 1,
  })
  expect(rt.lifecycleStatus('Frija 高手').events.find((event) => event.type === 'pending.error')?.data).toMatchObject({
    error: expect.stringContaining('UNAVAILABLE'),
  })
  expect(rt.lifecycleStatus('Rio').events.some((event) => event.type === 'subconscious.end')).toBe(true)
  await rt.lifecycleTick()
  expect(pendingCalls['Frija 高手']).toBe(1)
  expect(rt.lifecycleStatus('Frija 高手').events.find((event) => event.type === 'wake.backoff')).toBeDefined()
  expect(pendingCalls['Rio']).toBe(2)
  advance(120000)
  models.push(answer('Rio after timeout'))
  await rt.lifecycleTick()
  expect(pendingCalls['Frija 高手']).toBe(2)
  const rows = await vi.waitFor(() => {
    const found = rt.recent('Rio').filter((entry) => entry.session === 'group:g1')
    expect(found.length).toBe(1)
    return found
  })
  await vi.waitFor(() =>
    expect(rt.read({ name: 'Rio', session: 'group:g1', id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'Rio after timeout',
    }),
  )
})


test('wake timeout releases active turn and lifecycleRunning, then retries next tick', async () => {
  const { bridge, group, models, rt, seed, advance } = setup({
    env: { FRIDAY_BEING_WAKE_TIMEOUT_MS: '20' },
  })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'timeout wake' })
  models.push(focusReply([slice(session, 'timeout focus')]))
  await rt.lifecycleTick()
  advance(120000)
  models.push(new Promise<Response>(() => {}))
  const started = Date.now()
  await rt.lifecycleTick()
  expect(Date.now() - started).toBeLessThan(1000)
  expect(rt.busy()).toBe(false)
  const status = rt.lifecycleStatus('Rio')
  expect(status.events.find((event) => event.type === 'turn.timeout')?.data).toMatchObject({
    session,
    timeoutMs: 20,
  })
  expect(bridge.pending()).toHaveLength(1)
  models.push(answer('after timeout'))
  await rt.lifecycleTick()
  const rows = await vi.waitFor(() => {
    const found = rt
      .recent('Rio')
      .filter((entry) => entry.session === session && (rt.read({ name: 'Rio', session, id: String(entry.id) }, 0)?.reply as { type?: string } | undefined)?.type === 'done')
    expect(found.length).toBe(1)
    return found
  })
  expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
    type: 'done',
    output: 'after timeout',
  })
  expect(bridge.pending()).toEqual([])
})

test('new Being created after runtime start is discovered without restart', async () => {
  const { dir, fake, pendingCalls, rt } = setupMulti()
  const lib = client.openLibrary(dir, {}, dir)
  const fresh = lib.open({ name: '新来的', gender: '', persona: '' })
  await fresh.drain()
  lib.close()
  fake.addGroup('g2', '新群', [
    { id: '新来的', role: 'participant' },
    { id: 'bob', role: 'participant' },
    { id: 'owner', role: 'observer' },
  ])
  fake.receive('g2', { senderId: 'bob', text: 'hello new being' })
  await rt.lifecycleTick()
  expect(pendingCalls['新来的']).toBe(1)
  expect(rt.lifecycleStatus('新来的').events.length).toBeGreaterThan(0)
  expect(rt.lifecycleFocus('新来的')).toBeDefined()
})


test('receiving A2A turn marks wake.busy with receiving source', async () => {
  let port!: client.ChannelPort
  const adapter: client.ChannelAdapter = {
    relay: vi.fn(),
    close: vi.fn(),
    open: () => ({
      self: 'rio',
      contacts: () => [{ id: 'peer', name: 'Peer', kind: 'agent', channel: 'chat' }],
      channels: [
        {
          name: 'chat',
          endToEnd: true,
          start(own) {
            port = own
            return () => {}
          },
          async *call() {},
        },
      ],
    }),
  }
  const { dir, bridge, group, models, rt } = setup({
    adapter,
    env: { FRIDAY_BEING_A2A_TIMEOUT_MS: '200' },
  })
  await rt.channels.sync({
    op: 'channels',
    scope: 'd',
    owner: 'o',
    entries: [{ identity, model, cwd: dir, config: {} }],
  })
  models.push('hang')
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
  await pending
  await vi.waitFor(() => expect(rt.channels.receiving('Rio')).toBe(true), { interval: 5 })
  bridge.receive(group.id, { senderId: 'bob', text: 'while receiving' })
  await rt.lifecycleTick()
  const busy = rt.lifecycleStatus('Rio').events.find((event) => event.type === 'wake.busy')
  expect(busy?.data).toMatchObject({
    reason: 'receiving',
    receiving: true,
    sessions: ['group:' + group.id],
    activity: {
      own: false,
      guest: 1,
      receiving: true,
      lane: { label: 'a2a', turn: expect.stringMatching(/^a2a:/) },
      queued: 0,
    },
  })
  expect(
    rt
      .lifecycleStatus('Rio')
      .events.some(
        (event) =>
          event.type === 'a2a.respond' &&
          (event.data as { event?: string }).event === 'start',
      ),
  ).toBe(true)
  await vi.waitFor(() => expect(rt.channels.receiving('Rio')).toBe(false), { interval: 5 })
  expect(rt.recent('Rio').filter((entry) => entry.session === 'group:' + group.id)).toEqual([])
})


test('owner runtime injects high-priority memo policy/active summary and executes memo tools without approval, surviving restart', async () => {
  const { dir, env, models, requests, transport, rt, seed } = setup({ manualClose: true })
  await seed()
  const memoFile = join(dir, '.friday', 'being', 'memo.sqlite')
  expect(statSync(memoFile).mode & 0o777).toBe(0o600)
  const memoDb = new DatabaseSync(memoFile)
  try {
    expect(memoDb.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
  } finally {
    memoDb.close()
  }
  const lib = client.openLibrary(dir, {}, dir)
  lib.memo.add('Rio', { title: '已有任务', priority: 1, due: '2027-01-03', tags: ['pinned'], sessionId: 'desk' })
  lib.close()
  models.push(
    tool('memo_add', {
      title: '新任务', notes: '记下来', status: '', priority: '2', due: '', tags: 'work', links: '', session_id: '',
    }),
    answer('memo done'),
  )
  await rt.submit({ name: 'Rio', session: 'desk', id: 'owner-memo', identity, model, cwd: dir, message: '帮我记一下' })
  const row = rt.recent('Rio').find((entry) => entry.id === 'owner-memo')!
  expect(rt.read({ name: 'Rio', session: 'desk', id: 'owner-memo' }, 0)?.reply).toMatchObject({ type: 'done', output: 'memo done' })
  expect(row.state).toBe('done')
  const ownerBody = requests
    .map((body) => JSON.parse(body))
    .find((body) => JSON.stringify(body.messages).includes('帮我记一下'))!
  const ownerSystem = ownerBody.messages.find((message: any) => message.role === 'system')
  expect(ownerBody.messages[0].role).toBe('system')
  expect(ownerSystem.content).toContain('MEMO POLICY (HIGH PRIORITY')
  expect(ownerSystem.content).toContain('RAM')
  expect(ownerSystem.content).toContain('硬盘')
  expect(ownerSystem.content).toContain('已有任务')
  const ownerNonSystem = JSON.stringify(ownerBody.messages.filter((message: any) => message.role !== 'system'))
  expect(ownerNonSystem).not.toContain('MEMO POLICY (HIGH PRIORITY')
  expect(ownerNonSystem).not.toContain('已有任务')
  const ownerRaw = JSON.stringify(ownerBody)
  expect(ownerRaw.indexOf('MEMO POLICY (HIGH PRIORITY')).toBeLessThan(ownerRaw.indexOf('directory'))
  for (const line of String(ownerSystem.content).split('\n').filter((item: string) => item.startsWith('memo:')))
    expect([...line].length).toBeLessThanOrEqual(200)
  expect(rt.lifecycleStatus('Rio').events.find((event) => event.type === 'memo.add')?.data).toMatchObject({
    title: '新任务',
    being: 'Rio',
    status: 'todo',
  })
  const lib2 = client.openLibrary(dir, {}, dir)
  const memos = lib2.memo.list('Rio', { session: 'desk', status: 'all' })
  expect(memos.map((memo) => memo.title)).toEqual(expect.arrayContaining(['已有任务', '新任务']))
  expect(memos.find((memo) => memo.title === '新任务')).toMatchObject({ session_id: 'desk', tags: ['work'], priority: 2 })
  lib2.close()
  await rt.close()

  // Restart a fresh runtime on the same home: memos persist and are injected again.
  const rt2 = client.openRuntime(dir, env, transport as unknown as typeof fetch, undefined, undefined, { now: () => 2_000_000 })
  onTestFinished(() => rt2.close())
  models.push(answer('resumed'))
  await rt2.submit({ name: 'Rio', session: 'desk', id: 'owner-restart', identity, model, cwd: dir, message: '继续' })
  expect(rt2.read({ name: 'Rio', session: 'desk', id: 'owner-restart' }, 0)?.reply).toMatchObject({ type: 'done', output: 'resumed' })
  expect(requests.join('\n')).toContain('已有任务')
})

test('group focus injects active memos and group turn uses the same Being memo tools', async () => {
  const { dir, bridge, group, models, requests, rt, seed, advance } = setup()
  await seed()
  const session = 'group:' + group.id
  const lib = client.openLibrary(dir, {}, dir)
  lib.memo.add('Rio', { title: '群任务', sessionId: session, priority: 1, due: '2027-01-02' })
  lib.memo.add('Rio', { title: '全局任务', scope: 'being', status: 'doing' })
  lib.memo.add('Rio', { title: '别的会话任务', sessionId: 'other-session' })
  lib.memo.add('Rio', { title: '已完成任务', status: 'done', sessionId: session })
  lib.memo.add('Rio', { title: '已归档任务', status: 'archived', sessionId: session })
  lib.memo.add('Nova', { title: '别人的任务', sessionId: session })
  lib.close()
  bridge.receive(group.id, { senderId: 'bob', text: '电影会' })
  models.push(focusReply([slice(session, 'focus')]))
  await rt.lifecycleTick()
  const focus = rt.lifecycleFocus('Rio')!
  expect(focus.sessions[0]!.memories.join('\n')).toContain('群任务')
  expect(focus.globalNotes.join('\n')).toContain('全局任务')
  const focusText = JSON.stringify(focus)
  expect(focusText).not.toContain('别的会话任务')
  expect(focusText).not.toContain('已完成任务')
  expect(focusText).not.toContain('已归档任务')
  expect(focusText).not.toContain('别人的任务')
  advance(120000)
  models.push(
    tool('memo_add', {
      title: '群回复任务', notes: '', status: '', priority: '', due: '', tags: '', links: '', session_id: '',
    }),
    answer('ok group'),
  )
  await rt.lifecycleTick()
  const rows = await vi.waitFor(() => {
    const found = rt.recent('Rio').filter((entry) => entry.session === session)
    expect(found.length).toBe(1)
    return found
  })
  expect(rt.read({ name: 'Rio', session, id: String(rows[0]!.id) }, 0)?.reply).toMatchObject({
    type: 'done',
    output: 'ok group',
  })
  const groupBody = requests
    .map((body) => JSON.parse(body))
    .find((body) => JSON.stringify(body.messages).includes('New group messages in session'))!
  const groupSystem = groupBody.messages.find((message: any) => message.role === 'system')
  expect(groupBody.messages[0].role).toBe('system')
  expect(groupSystem.content).toContain('MEMO POLICY (HIGH PRIORITY')
  expect(groupSystem.content).toContain('群任务')
  expect(groupSystem.content).toContain('全局任务')
  expect(groupSystem.content).not.toContain('别的会话任务')
  const groupNonSystem = JSON.stringify(groupBody.messages.filter((message: any) => message.role !== 'system'))
  expect(groupNonSystem).not.toContain('MEMO POLICY (HIGH PRIORITY')
  expect(groupNonSystem).not.toContain('memo:memo.policy')
  expect(groupNonSystem).not.toContain('memo:memo.active')
  const groupRaw = JSON.stringify(groupBody)
  expect(groupRaw.indexOf('MEMO POLICY (HIGH PRIORITY')).toBeLessThan(groupRaw.indexOf('directory'))
  const lib2 = client.openLibrary(dir, {}, dir)
  expect(lib2.memo.list('Rio', { session }).find((memo) => memo.title === '群回复任务')).toMatchObject({
    scope: 'session',
    session_id: session,
  })
  lib2.close()
  expect(rt.lifecycleStatus('Rio').events.find((event) => event.type === 'memo.add')?.data).toMatchObject({
    title: '群回复任务',
  })
})
