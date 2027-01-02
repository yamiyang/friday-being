import { expect, test, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { openSessions } from '../../packages/being/src/conversations.js'
import {
  InMemoryGroupBridge,
  groupBeings,
  groupPlugin,
  groupToolsFromEnv,
  httpGroupBridge,
  type GroupBridge,
} from '../../packages/being/src/group.js'

const being = { id: 'Friday', name: 'Friday' }
const ctx = {} as never
function tool(plugin: ReturnType<typeof groupPlugin>, name: string) {
  const found = plugin.tools.tools.find((entry) => entry.name === name)!
  return (args: Record<string, string>) => found.execute(args, ctx)
}
function open() {
  const db = new DatabaseSync(':memory:')
  const sessions = openSessions(db, 'space', () => 100)
  const bridge = new InMemoryGroupBridge(being, { now: () => 200 })
  const plugin = groupPlugin(bridge, { being, sessions, now: () => 300 })
  return { db, sessions, bridge, plugin }
}

test('InMemoryGroupBridge tracks groups, messages, mentions and observer silence', async () => {
  let at = 1
  const bridge = new InMemoryGroupBridge(being, { now: () => ++at })
  const group = bridge.create('Trip', ['bob', 'owner', 'bob', 'Friday'])
  expect(group.members.map((member) => [member.id, member.role])).toEqual([
    ['Friday', 'participant'],
    ['bob', 'participant'],
    ['owner', 'observer'],
  ])
  bridge.add(group.id, 'bob')
  bridge.add(group.id, 'carol')
  expect(bridge.members(group.id).members.map((member) => member.id)).toContain('carol')
  expect(bridge.pending()).toEqual([])
  const sent = bridge.send(group.id, 'hi')
  expect(sent).toMatchObject({ senderId: 'Friday', senderName: 'Friday', senderKind: 'agent', text: 'hi' })
  bridge.receive(group.id, { senderId: 'bob', senderName: 'Bob', senderKind: 'human', text: 'hello' })
  bridge.receive(group.id, { senderId: 'bob', text: 'ping', mentions: ['Friday'] })
  bridge.receive(group.id, { senderId: 'bob', text: 'id ping', mentions: ['Friday'] })
  bridge.receive(group.id, { senderId: 'bob', text: 'at @Friday' })
  bridge.receive(group.id, { senderId: 'bob', text: 'at @Friday' })
  const pending = bridge.pending()
  expect(pending).toHaveLength(1)
  expect(pending[0]).toMatchObject({ unread: 5, mentionsSelf: true })
  expect(pending[0]!.messages[0]).toMatchObject({ senderName: 'Bob', senderKind: 'human' })
  const page = bridge.read(group.id, '')
  expect(page.messages).toHaveLength(4)
  expect(page.nextBefore).toBe(page.messages[0]!.id)
  expect(bridge.pending()).toEqual([])
  expect(bridge.read(group.id, 'missing').nextBefore).toBe('m4')
  const silent = bridge.create('Quiet', ['bob'])
  bridge.receive(silent.id, { senderId: 'bob', text: 'nothing for you' })
  expect(bridge.pending()).toEqual([
    expect.objectContaining({ unread: 1, mentionsSelf: false }),
  ])
  expect(() => bridge.add('missing', 'x')).toThrow('NOT_FOUND')
  expect(() => bridge.send('missing', 'x')).toThrow('NOT_FOUND')
  expect(() => bridge.members('missing')).toThrow('NOT_FOUND')
  expect(() => bridge.read('missing')).toThrow('NOT_FOUND')
  expect(() => bridge.receive('missing', { senderId: 'bob', text: 'x' })).toThrow('NOT_FOUND')
  const observer = new InMemoryGroupBridge(being, { role: 'observer' })
  const hidden = observer.create('Hidden', ['bob'])
  observer.receive(hidden.id, { senderId: 'bob', text: '@Friday' })
  expect(observer.pending()).toEqual([])
})

test('groupPlugin exposes group tools, projects group sessions and pending items', async () => {
  const { sessions, bridge, plugin } = open()
  expect(await plugin.pending()).toEqual([])
  await expect(tool(plugin, 'group.create')({ title: ' ', members: 'bob' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(tool(plugin, 'group.add')({ group: 'g1', member: '' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(tool(plugin, 'group.send')({ group: 'g1', text: ' ' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(tool(plugin, 'group.read')({ group: '', before: '' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(tool(plugin, 'group.members')({ group: '' })).rejects.toThrow('INVALID_ARGUMENTS')
  const created = JSON.parse(await tool(plugin, 'group.create')({ title: 'Trip', members: 'bob, owner' }))
  expect(created.title).toBe('Trip')
  const summary = sessions.get('group:' + created.id)!
  expect(summary).toMatchObject({ kind: 'group', title: 'Trip', interest: 0.5 })
  expect(summary.participants.map((actor) => actor.id)).toEqual(['Friday', 'bob'])
  expect(summary.members).toEqual([
    { actorId: 'Friday', role: 'participant' },
    { actorId: 'bob', role: 'participant' },
    { actorId: 'owner', role: 'observer' },
  ])
  const noMembers = JSON.parse(await tool(plugin, 'group.create')({ title: 'Empty', members: undefined as never }))
  expect(noMembers.members).toHaveLength(1)
  const added = JSON.parse(await tool(plugin, 'group.add')({ group: created.id, member: 'carol' }))
  expect(added.members.map((member: { id: string }) => member.id)).toContain('carol')
  expect(sessions.get('group:' + created.id)!.members.map((member) => member.actorId)).toContain('carol')
  bridge.receive(created.id, { senderId: 'bob', senderName: 'Bob', text: 'hello group' })
  const pending = await plugin.pending()
  expect(pending).toEqual([
    expect.objectContaining({ session: 'group:' + created.id, kind: 'group', urgent: false, priority: 'normal', interest: 0.5 }),
  ])
  expect((await plugin.pending())[0]!.text).toBe('hello group')
  expect(sessions.get('group:' + created.id)!.unread).toBe(1)
  bridge.receive(created.id, { senderId: 'bob', text: '@Friday look' })
  const urgent = await plugin.pending()
  expect(urgent[0]).toMatchObject({ urgent: true, priority: 'urgent' })
  const page = JSON.parse(await tool(plugin, 'group.read')({ group: created.id, before: '' }))
  expect(page.messages).toHaveLength(2)
  expect(sessions.get('group:' + created.id)!.unread).toBe(0)
  await tool(plugin, 'group.read')({ group: created.id, before: page.messages[0].id })
  const sent = JSON.parse(await tool(plugin, 'group.send')({ group: created.id, text: 'reply' }))
  expect(sent).toMatchObject({ senderId: 'Friday', text: 'reply' })
  expect(sessions.read('group:' + created.id).at(-1)).toMatchObject({ role: 'assistant', text: 'reply' })
  const members = JSON.parse(await tool(plugin, 'group.members')({ group: created.id }))
  expect(members.title).toBe('Trip')
  plugin.syncGroup({ id: 'ghost', title: 'Ghost', members: [{ id: 'bob', name: 'bob', kind: 'agent', role: 'participant' }] })
  expect(sessions.get('group:ghost')!.members[0]).toEqual({ actorId: 'Friday', role: 'participant' })
  bridge.receive(created.id, { senderId: 'bob', text: 'later' })
  const explicit = groupPlugin(bridge, { being, sessions, now: () => 300, interest: 0.8 })
  expect((await explicit.pending())[0]).toMatchObject({ interest: 0.8, urgent: false })
})

test('groupPlugin skips an empty pending entry and observer has no pending', async () => {
  const { sessions } = open()
  const emptyGroup = { id: 'g', title: 'G', members: [{ id: 'Friday', name: 'Friday', kind: 'agent' as const, role: 'participant' as const }] }
  const bridge: GroupBridge = {
    create: () => emptyGroup,
    add: () => emptyGroup,
    send: () => ({ id: 'm', group: 'g', senderId: 'Friday', senderName: 'Friday', senderKind: 'agent', text: 'x', at: 1 }),
    read: () => ({ group: emptyGroup, messages: [], nextBefore: null }),
    members: () => emptyGroup,
    pending: () => [{ group: emptyGroup, messages: [], unread: 0, mentionsSelf: false }],
  }
  const plugin = groupPlugin(bridge, { being, sessions, now: () => 1 })
  expect(await plugin.pending()).toEqual([])
})

test('httpGroupBridge calls Chat bridge endpoints with bearer auth', async () => {
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = []
  const transport = vi.fn(async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, init })
    return { ok: true, json: async () => ({ ok: true }) }
  })
  const bridge = httpGroupBridge({ baseURL: 'http://127.0.0.1:9/', token: 'secret', transport })
  await bridge.create('Trip', ['bob'])
  await bridge.add('g/1', 'carol')
  await bridge.send('g/1', 'hi')
  await bridge.read('g/1', '')
  await bridge.read('g/1', 'm1')
  await bridge.members('g/1')
  await bridge.pending()
  expect(calls[0]!.url).toBe('http://127.0.0.1:9/groups')
  expect(calls[0]!.init.headers).toEqual({
    Authorization: 'Bearer secret',
    'Content-Type': 'application/json',
  })
  expect(calls[0]!.init.body).toBe(JSON.stringify({ title: 'Trip', members: ['bob'] }))
  expect(calls[2]!.url).toBe('http://127.0.0.1:9/groups/g%2F1/messages')
  expect(calls[4]!.url).toBe('http://127.0.0.1:9/groups/g%2F1/messages?before=m1')
  expect(calls[5]!.url).toBe('http://127.0.0.1:9/groups/g%2F1/members')
  expect(calls[6]!.url).toBe('http://127.0.0.1:9/pending')
  expect(calls[4]!.init.body).toBeUndefined()
  const failing = httpGroupBridge({
    baseURL: 'http://127.0.0.1:9',
    token: 'secret',
    transport: async () => ({ ok: false, json: async () => ({}) }),
  })
  await expect(failing.pending()).rejects.toThrow('UNAVAILABLE')
})

test('updateMeta updates optional fields and rejects unknown sessions', () => {
  const db = new DatabaseSync(':memory:')
  const sessions = openSessions(db, 'space', () => 10)
  sessions.ensure('g', { kind: 'group', title: 'Old', participants: [], members: [] })
  const updated = sessions.updateMeta('g', {
    kind: 'group',
    title: 'New',
    participants: [],
    members: [],
    relevance: 0.4,
  })
  expect(updated).toMatchObject({ title: 'New', relevance: 0.4 })
  expect(updated.nextCheckAt).toBeUndefined()
  expect(updated.interest).toBeUndefined()
  expect(() =>
    sessions.updateMeta('missing', { kind: 'group', title: 'X', participants: [], members: [] }),
  ).toThrow('NOT_FOUND')
})

test('groupPlugin defaults now and exposes defaults without explicit interest', async () => {
  const db = new DatabaseSync(':memory:')
  const sessions = openSessions(db, 'space', () => 10)
  const bridge = new InMemoryGroupBridge(being)
  const plugin = groupPlugin(bridge, { being, sessions })
  const created = JSON.parse(await tool(plugin, 'group.create')({ title: 'Now', members: 'bob' }))
  expect(sessions.get('group:' + created.id)).toMatchObject({ interest: 0.5 })
  bridge.receive(created.id, { senderId: 'bob', text: 'hi' })
  expect((await plugin.pending())[0]).toMatchObject({ interest: 0.5 })
})


test('groupToolsFromEnv requires url, token, transport and optional being scope', () => {
  const db = new DatabaseSync(':memory:')
  const sessions = openSessions(db, 'space', () => 1)
  const transport = async () => ({ ok: true, json: async () => [] })
  expect(groupToolsFromEnv({}, being, transport, sessions)).toBeUndefined()
  expect(groupToolsFromEnv({ FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x' }, being, transport, sessions)).toBeUndefined()
  expect(
    groupToolsFromEnv({ FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't' }, being, undefined, sessions),
  ).toBeUndefined()
  expect(
    groupToolsFromEnv(
      { FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't', FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Other' },
      being,
      transport,
      sessions,
    ),
  ).toBeUndefined()
  const tools = groupToolsFromEnv(
    { FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't', FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Friday' },
    being,
    transport,
    sessions,
  )!
  expect(tools.tools.map((entry) => entry.name)).toContain('group.read')
  expect(
    groupToolsFromEnv({ FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't' }, being, transport, sessions),
  ).toBeDefined()
  expect(
    groupToolsFromEnv(
      { FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't', FRIDAY_BEING_GROUP_BRIDGE_BEINGS: '*' },
      being,
      transport,
      sessions,
    ),
  ).toBeDefined()
  expect(
    groupToolsFromEnv(
      { FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't', FRIDAY_BEING_GROUP_BRIDGE_BEINGS: 'Other' },
      being,
      transport,
      sessions,
    ),
  ).toBeUndefined()
  expect(
    groupToolsFromEnv(
      { FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x', FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't', FRIDAY_BEING_GROUP_BRIDGE_BEINGS: 'Other,Friday' },
      being,
      transport,
      sessions,
    ),
  ).toBeDefined()
  expect(
    groupToolsFromEnv(
      {
        FRIDAY_BEING_GROUP_BRIDGE_URL: 'http://x',
        FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 't',
        FRIDAY_BEING_GROUP_BRIDGE_TIMEOUT_MS: '50',
      },
      being,
      transport,
      sessions,
    ),
  ).toBeDefined()
})

test('httpGroupBridge times out hanging requests', async () => {
  let signal: AbortSignal | undefined
  const bridge = httpGroupBridge({
    baseURL: 'http://x',
    token: 'secret',
    timeoutMs: 20,
    transport: async (_url, init) => {
      signal = init.signal
      return new Promise(() => {})
    },
  })
  await expect(bridge.pending()).rejects.toThrow('UNAVAILABLE')
  expect(signal).toBeInstanceOf(AbortSignal)
  expect(signal!.aborted).toBe(true)
})

test('groupBeings resolves * and comma lists', () => {
  const identities = [{ name: 'Friday' }, { name: 'Nova' }]
  expect(groupBeings({}, identities)).toEqual(identities)
  expect(groupBeings({ FRIDAY_BEING_GROUP_BRIDGE_BEINGS: '  ' }, identities)).toEqual(identities)
  expect(groupBeings({ FRIDAY_BEING_GROUP_BRIDGE_BEINGS: '*' }, identities)).toEqual(identities)
  expect(groupBeings({ FRIDAY_BEING_GROUP_BRIDGE_BEINGS: 'Friday, Nova' }, identities)).toEqual(identities)
  expect(groupBeings({ FRIDAY_BEING_GROUP_BRIDGE_BEINGS: 'Friday' }, identities)).toEqual([{ name: 'Friday' }])
  expect(groupBeings({ FRIDAY_BEING_GROUP_BRIDGE_BEING: 'Nova' }, identities)).toEqual([{ name: 'Nova' }])
})

test('httpGroupBridge passes the Being as an encoded query parameter', async () => {
  const urls: string[] = []
  const bridge = httpGroupBridge({
    baseURL: 'http://x/',
    token: 'secret',
    being: 'Frija 高手',
    transport: async (url) => {
      urls.push(url)
      return { ok: true, json: async () => [] }
    },
  })
  await bridge.pending()
  await bridge.read('g1', 'm2')
  expect(urls[0]).toBe('http://x/pending?being=Frija%20%E9%AB%98%E6%89%8B')
  expect(urls[1]).toBe('http://x/groups/g1/messages?before=m2&being=Frija%20%E9%AB%98%E6%89%8B')
  const plain = httpGroupBridge({
    baseURL: 'http://x',
    token: 'secret',
    transport: async (url) => {
      urls.push(url)
      return { ok: true, json: async () => [] }
    },
  })
  await plain.pending()
  await plain.read('g1')
  expect(urls.slice(2)).toEqual(['http://x/pending', 'http://x/groups/g1/messages'])
})


test('group tools accept group:<id> as well as the bare group id', async () => {
  const { sessions, bridge, plugin } = open()
  const created = JSON.parse(await tool(plugin, 'group.create')({ title: 'Prefixed', members: 'bob' }))
  const prefixed = 'group:' + created.id
  expect(JSON.parse(await tool(plugin, 'group.members')({ group: prefixed })).id).toBe(created.id)
  expect(JSON.parse(await tool(plugin, 'group.add')({ group: prefixed, member: 'carol' })).members.map((m: { id: string }) => m.id)).toContain('carol')
  bridge.receive(created.id, { senderId: 'bob', text: 'hello' })
  const page = JSON.parse(await tool(plugin, 'group.read')({ group: prefixed, before: '' }))
  expect(page.messages[0].text).toBe('hello')
  expect(JSON.parse(await tool(plugin, 'group.send')({ group: prefixed, text: 'reply' })).group).toBe(created.id)
  expect(sessions.get('group:' + created.id)!.title).toBe('Prefixed')
})
