import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as client from '../../packages/being/src/client.js'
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
function setup(options: { role?: 'participant' | 'observer'; env?: Record<string, string | undefined>; manualClose?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'group-rt-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = new InMemoryGroupBridge({ id: 'Rio', name: 'Rio' }, { now: () => 100, role: options.role })
  const group = bridge.create('Team', ['bob', 'owner'])
  const models: Response[] = []
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const textUrl = String(url)
    if (!textUrl.startsWith(base)) {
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
    FRIDAY_BEING_GROUP_POLL_MS: '60000',
    ...options.env,
  }
  const rt = client.openRuntime(dir, env, transport as unknown as typeof fetch)
  if (!options.manualClose) onTestFinished(() => rt.close())
  async function seed() {
    models.push(answer('seed'))
    await rt.submit({ name: 'Rio', session: 'desk', id: 'seed', identity, model, cwd: dir, message: 'hello' })
  }
  return { dir, bridge, group, models, transport, rt, seed }
}
async function waitApproval(rt: ReturnType<typeof setup>['rt'], session: string) {
  const row = await vi.waitFor(() => {
    const found = rt.recent('Rio').find((entry) => entry.session === session)
    expect(found).toBeDefined()
    return found!
  })
  const key = { name: 'Rio', session, id: String(row.id) }
  await vi.waitFor(() => {
    expect(rt.read(key, 0)?.events.some((event) => event.type === 'approval')).toBe(true)
  })
  return key
}

test('Chat group message wakes Being, replies through group.send and does not repeat', async () => {
  const { bridge, group, models, rt, seed } = setup()
  await seed()
  bridge.receive(group.id, { senderId: 'bob', senderName: 'Bob', senderKind: 'human', text: '大家好' })
  models.push(
    tool('group_read', { group: group.id, before: '' }),
    tool('group_send', { group: group.id, text: 'Hello everyone' }),
    answer('replied'),
  )
  await rt.groupPoll()
  const session = 'group:' + group.id
  await vi.waitFor(() => {
    const row = rt.recent('Rio').find((entry) => entry.session === session)
    expect(row).toBeDefined()
    expect(rt.read({ name: 'Rio', session, id: String(row!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'replied' })
  })
  expect(bridge.read(group.id, '').messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ senderId: 'Rio', text: 'Hello everyone' })]),
  )
  const before = rt.recent('Rio').length
  await rt.groupPoll()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(rt.recent('Rio').length).toBe(before)
  const summary = rt.sessions.list('Rio').find((entry) => entry.id === session)!
  expect(summary).toMatchObject({ kind: 'group', title: 'Team' })
  expect(summary.participants.map((actor) => actor.id)).toEqual(['Rio', 'bob'])
  expect(summary.members).toEqual(expect.arrayContaining([{ actorId: 'owner', role: 'observer' }]))
  expect(rt.sessions.read('Rio', session).map((message) => message.text)).toEqual(
    expect.arrayContaining(['大家好', 'Hello everyone']),
  )
})

test('@Being group mention preempts queued normal groups and is delivered once', async () => {
  const { bridge, group, models, rt, seed } = setup()
  await seed()
  const other = bridge.create('Other', ['bob'])
  const third = bridge.create('Third', ['bob'])
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'normal message' })
  models.push(tool('group_create', { title: 'Held', members: 'bob' }), answer('first done'))
  await rt.groupPoll()
  const key = await waitApproval(rt, session)
  bridge.receive(group.id, { senderId: 'bob', text: 'later normal' })
  bridge.receive(other.id, { senderId: 'bob', text: '@Rio urgent', mentions: ['Rio'] })
  bridge.receive(third.id, { senderId: 'bob', text: 'third normal' })
  models.push(answer('urgent handled'), answer('normal handled'), answer('third handled'))
  await rt.groupPoll()
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(rt.approve(key, rt.read(key, 0)!.events.find((event) => event.type === 'approval')!.id, true)).toBe(true)
  await vi.waitFor(() => expect(rt.read(key, 0)?.reply).toMatchObject({ type: 'done' }))
  await vi.waitFor(() => {
    const rows = rt.recent('Rio')
    const otherRow = rows.find((entry) => entry.session === 'group:' + other.id)
    expect(otherRow).toBeDefined()
    expect(rt.read({ name: 'Rio', session: 'group:' + other.id, id: String(otherRow!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'urgent handled' })
    const later = rows.find((entry) => entry.session === session && entry.id !== key.id)
    expect(later).toBeDefined()
    expect(rt.read({ name: 'Rio', session, id: String(later!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'normal handled' })
    const thirdRow = rows.find((entry) => entry.session === 'group:' + third.id)
    expect(thirdRow).toBeDefined()
    expect(rt.read({ name: 'Rio', session: 'group:' + third.id, id: String(thirdRow!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'third handled' })
  })
  const before = rt.recent('Rio').length
  await rt.groupPoll()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(rt.recent('Rio').length).toBe(before)
})

test('auto polling wakes on unread group messages', async () => {
  const { bridge, group, models, rt, seed } = setup({ env: { FRIDAY_BEING_GROUP_POLL_MS: '10' } })
  await seed()
  bridge.receive(group.id, { senderId: 'bob', text: 'auto hello' })
  models.push(answer('auto reply'))
  const session = 'group:' + group.id
  await vi.waitFor(() => {
    const row = rt.recent('Rio').find((entry) => entry.session === session)
    expect(row).toBeDefined()
    expect(rt.read({ name: 'Rio', session, id: String(row!.id) }, 0)?.reply).toMatchObject({ type: 'done', output: 'auto reply' })
  })
})

test('observer group membership never wakes the Being', async () => {
  const { bridge, group, models, rt, seed } = setup({ role: 'observer' })
  await seed()
  bridge.receive(group.id, { senderId: 'bob', text: '@Rio hello' })
  await rt.groupPoll()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(rt.recent('Rio').filter((entry) => entry.session === 'group:' + group.id)).toEqual([])
  expect(models).toEqual([])
})

test('group polling handles missing bridge, empty library, default being and unknown target', async () => {
  const noBridge = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_URL: '' } })
  await noBridge.rt.groupPoll()
  const empty = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_BEING: undefined, FRIDAY_BEING_GROUP_POLL_MS: undefined } })
  await empty.rt.groupPoll()
  await empty.seed()
  await empty.rt.groupPoll()
  const unknown = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Ghost' } })
  await unknown.seed()
  await unknown.rt.groupPoll()
  const noToken = setup({ env: { FRIDAY_BEING_GROUP_BRIDGE_TOKEN: '' } })
  await noToken.rt.groupPoll()
  const firstWake = setup()
  bridge0(firstWake.bridge).receive(firstWake.group.id, { senderId: 'bob', text: 'before seed' })
  const lib = client.openLibrary(firstWake.dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' })
  try {
    lib.open(identity, model)
    expect(lib.list().map((entry) => entry.name)).toContain('Rio')
  } finally {
    lib.close()
  }
  firstWake.models.push(answer('from prior-less wake'))
  await firstWake.rt.groupPoll()
  await vi.waitFor(() => {
    const row = firstWake.rt.recent('Rio').find((entry) => entry.session === 'group:' + firstWake.group.id)
    expect(row).toBeDefined()
  })
})
function bridge0(bridge: InMemoryGroupBridge) {
  return bridge
}


test('closing runtime clears queued group wake timers', async () => {
  const { bridge, group, models, rt, seed } = setup({ manualClose: true })
  await seed()
  const session = 'group:' + group.id
  bridge.receive(group.id, { senderId: 'bob', text: 'first' })
  models.push(tool('group_create', { title: 'Held', members: 'bob' }))
  await rt.groupPoll()
  const key = await waitApproval(rt, session)
  expect(key.id).toBeTruthy()
  bridge.receive(group.id, { senderId: 'bob', text: 'queued' })
  await rt.groupPoll()
  await rt.close()
})
