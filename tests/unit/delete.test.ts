import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as client from '../../packages/being/src/client.js'
import { InMemoryGroupBridge } from '../../packages/being/src/group.js'
import { deleteBeingData } from '../../packages/being/src/deletion.js'

const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
function answer(content: string) {
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { completion_tokens: 2, prompt_tokens: 4 },
  })
}
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'delete-being-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function identity(name: string) {
  return { name, gender: '', persona: 'reader' }
}
function seed(library: ReturnType<typeof client.openLibrary>, name: string) {
  const actor = library.open(identity(name))
  actor.sessions.ensure('s1', {
    kind: 'human',
    title: 'Owner',
    participants: [
      { kind: 'agent', id: name, name, principalId: 'owner' },
      { kind: 'human', id: 'owner', name: 'Owner', principalId: 'owner' },
    ],
    members: [
      { actorId: name, role: 'participant' },
      { actorId: 'owner', role: 'participant' },
    ],
  })
  actor.sessions.record('s1', {
    senderId: 'owner',
    senderName: 'Owner',
    senderKind: 'human',
    role: 'user',
    text: 'hello ' + name,
  })
  actor.inspect('s1')
  library.memo.add(name, { title: 'task ' + name, notes: 'detail', sessionId: 's1' })
  return actor
}
function countSpace(file: string, space: string) {
  const db = new DatabaseSync(file)
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]
    const counts: Record<string, number> = {}
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]
      if (!columns.some((column) => column.name === 'space')) continue
      counts[name] = Number(
        (db.prepare(`SELECT COUNT(*) AS n FROM ${name} WHERE space=?`).get(space) as { n: number }).n,
      )
    }
    return counts
  } finally {
    db.close()
  }
}

test('deleteBeingData handles minimal stores, missing Beings, last Being and invalid paths', () => {
  const dir = home()
  expect(() => deleteBeingData(dir, 'River')).toThrow('NOT_FOUND')
  const root = join(dir, '.friday', 'being')
  mkdirSync(root, { recursive: true })
  const file = join(root, 'memory.sqlite')
  new DatabaseSync(file).close()
  expect(() => deleteBeingData(dir, 'River')).toThrow('NOT_FOUND')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE beings(space TEXT PRIMARY KEY, name TEXT)')
  const space = (name: string) => JSON.stringify(['local', 'self', name])
  db.prepare('INSERT INTO beings VALUES(?,?)').run(space('River'), 'River')
  db.close()
  expect(() => deleteBeingData(dir, 'River')).toThrow('LAST_BEING')
  const db2 = new DatabaseSync(file)
  db2.prepare('INSERT INTO beings VALUES(?,?)').run(space('Nova'), 'Nova')
  db2.close()
  expect(() => deleteBeingData(dir, 'Ghost')).toThrow('NOT_FOUND')
  expect(deleteBeingData(dir, 'River')).toEqual({
    name: 'River',
    deleted: true,
    removed: {
      identity: 1,
      links: 0,
      notes: 0,
      events: 0,
      forgotten: 0,
      wallets: 0,
      runs: 0,
      windows: 0,
      historyUsage: 0,
      transcriptMessages: 0,
      transcriptImages: 0,
      blocks: 0,
      sessions: 0,
      sessionMessages: 0,
      a2aSessions: 0,
      sessionSeen: 0,
      critic: 0,
      dream: 0,
      life: 0,
      watch: 0,
      psyche: 0,
      feedback: 0,
      a2aTasks: 0,
      planSelections: 0,
      turns: 0,
      attempts: 0,
      enrolled: 0,
      personalIds: 0,
      memos: 0,
      lifecycleFocus: 0,
      lifecycleEvents: 0,
    },
  })
  expect(() => deleteBeingData(dir, 'River')).toThrow('NOT_FOUND')
  expect(() => deleteBeingData(dir, 'Nova')).toThrow('LAST_BEING')
  const db3 = new DatabaseSync(file)
  db3.prepare('INSERT INTO beings VALUES(?,?)').run(space('River'), 'River')
  db3.close()
  writeFileSync(join(dir, 'target'), '')
  symlinkSync(join(dir, 'target'), join(root, 'memo.sqlite'))
  expect(() => deleteBeingData(dir, 'River')).toThrow('INVALID_BEING_PATH')
  expect(countSpace(file, space('River')).beings).toBe(1)
})

test('library delete cleans every Being store offline, keeps other Beings, is repeat-safe and does not revive', async () => {
  const dir = home()
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  seed(library, 'River')
  seed(library, 'Nova')
  library.describe('River')
  const transport = vi.fn<typeof fetch>().mockResolvedValue(answer('done'))
  const rt = client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport)
  await rt.submit({
    name: 'River',
    session: 's1',
    id: 't1',
    identity: identity('River'),
    model,
    cwd: dir,
    message: 'remember this',
  })
  await rt.close()
  const root = join(dir, '.friday', 'being')
  const plans = new DatabaseSync(join(root, 'plans.sqlite'))
  plans.exec(
    "INSERT OR IGNORE INTO plan_accounts_v1(provider,id,subject,label,credential,lease) VALUES('p','a','s','l','cred',0);" +
      "INSERT OR REPLACE INTO plan_selection_v1(name,provider,account,model) VALUES('River','p','a','m'),('Nova','p','a','m');",
  )
  plans.close()
  const lifecycle = new DatabaseSync(join(root, 'lifecycle.sqlite'))
  lifecycle
    .prepare(
      'INSERT INTO focus_v1(space,revision,updated_at,expires_at,payload) VALUES(?,?,?,?,?)',
    )
    .run('lifecycle:River', 1, 1, 2, '{}')
  lifecycle
    .prepare('INSERT INTO lifecycle_events_v1(at,being,type,data) VALUES(?,?,?,?)')
    .run(1, 'River', 'test', '{}')
  lifecycle
    .prepare('INSERT INTO lifecycle_events_v1(at,being,type,data) VALUES(?,?,?,?)')
    .run(1, 'Nova', 'test', '{}')
  lifecycle.close()
  const summary = await library.delete('River')
  expect(summary.name).toBe('River')
  expect(summary.deleted).toBe(true)
  expect(summary.removed).toMatchObject({
    identity: 1,
    sessions: 1,
    sessionMessages: expect.any(Number),
    memos: 1,
    turns: 1,
    attempts: 1,
    personalIds: 1,
    lifecycleFocus: 1,
    lifecycleEvents: 1,
    planSelections: 1,
  })
  expect(summary.removed.sessionMessages).toBeGreaterThan(0)
  expect(summary.removed.windows).toBeGreaterThan(0)
  expect(summary.removed.transcriptMessages).toBeGreaterThan(0)
  expect(library.list().map((item) => item.name)).toEqual(['Nova'])
  expect(library.sessions('River').list()).toEqual([])
  expect(library.memo.inspect('River', 's1')).toEqual({ memos: [], activeCount: 0, doneCount: 0 })
  const riverSpace = JSON.stringify(['local', 'self', 'River'])
  const novaSpace = JSON.stringify(['local', 'self', 'Nova'])
  const memoryFile = join(root, 'memory.sqlite')
  expect(Object.values(countSpace(memoryFile, riverSpace)).every((value) => value === 0)).toBe(true)
  expect(countSpace(memoryFile, novaSpace).beings).toBe(1)
  expect(countSpace(memoryFile, novaSpace).sessions_v1).toBe(1)
  const runtimeDb = new DatabaseSync(join(root, 'runtime.sqlite'))
  try {
    expect(
      runtimeDb.prepare('SELECT COUNT(*) AS n FROM turns_v1 WHERE name=?').get('River'),
    ).toEqual({ n: 0 })
    expect(
      runtimeDb.prepare('SELECT COUNT(*) AS n FROM personal_ids WHERE alias=?').get('River'),
    ).toEqual({ n: 0 })
  } finally {
    runtimeDb.close()
  }
  const lifecycleDb = new DatabaseSync(join(root, 'lifecycle.sqlite'))
  try {
    expect(
      lifecycleDb.prepare('SELECT COUNT(*) AS n FROM lifecycle_events_v1 WHERE being=?').get('River'),
    ).toEqual({ n: 0 })
    expect(
      lifecycleDb.prepare('SELECT COUNT(*) AS n FROM lifecycle_events_v1 WHERE being=?').get('Nova'),
    ).toEqual({ n: 1 })
  } finally {
    lifecycleDb.close()
  }
  const plansDb = new DatabaseSync(join(root, 'plans.sqlite'))
  try {
    expect(
      plansDb.prepare('SELECT COUNT(*) AS n FROM plan_selection_v1 WHERE name=?').get('River'),
    ).toEqual({ n: 0 })
    expect(
      plansDb.prepare('SELECT COUNT(*) AS n FROM plan_selection_v1 WHERE name=?').get('Nova'),
    ).toEqual({ n: 1 })
  } finally {
    plansDb.close()
  }
  expect(library.memo.inspect('Nova', 's1').memos.map((memo) => memo.title)).toEqual(['task Nova'])
  await expect(library.delete('River')).rejects.toThrow('NOT_FOUND')
  await expect(library.delete('Ghost')).rejects.toThrow('NOT_FOUND')
  await expect(library.delete('Nova')).rejects.toThrow('LAST_BEING')
  library.close()
  const reopened = client.openLibrary(dir, {}, dir)
  try {
    expect(reopened.list().map((item) => item.name)).toEqual(['Nova'])
    expect(reopened.sessions('River').list()).toEqual([])
    expect(reopened.memo.inspect('River', 's1')).toEqual({ memos: [], activeCount: 0, doneCount: 0 })
    expect(reopened.sessions('Nova').list().map((session) => session.id)).toEqual(['s1'])
    expect(reopened.memo.inspect('Nova', 's1').memos).toHaveLength(1)
  } finally {
    reopened.close()
  }
})


test('runtime IPC being.delete aborts an active owner turn, cleans stores and keeps other Beings', async () => {
  const dir = home()
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  seed(library, 'River')
  seed(library, 'Nova')
  library.close()
  const transport = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
        once: true,
      })
    }),
  )
  const server = await client.listenRuntime(
    dir,
    { FRIDAY_BEING_CRITIC_TOKENS: '0', FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000' },
    transport as unknown as typeof fetch,
  )
  const runtime = client.runtimeClient(dir)
  try {
    const input = {
      name: 'River',
      session: 's1',
      id: 'active',
      identity: identity('River'),
      model,
      cwd: dir,
      message: 'hang until deleted',
    }
    await runtime.call({ op: 'submit', input })
    await vi.waitFor(() => expect(transport).toHaveBeenCalled())
    expect(await runtime.call({ op: 'recent', name: 'River' })).toMatchObject([{ state: 'running' }])
    const summary = await runtime.being.delete('River')
    expect(summary).toMatchObject({ name: 'River', deleted: true })
    expect(summary.removed.turns).toBe(1)
    expect(summary.removed.memos).toBe(1)
    expect(summary.removed.identity).toBe(1)
    expect(summary.removed.sessions).toBe(1)
    expect(await runtime.call({ op: 'recent', name: 'River' })).toEqual([])
    expect(await runtime.lifecycle.status('River')).toMatchObject({ focus: [], events: [] })
    await expect(runtime.being.delete('River')).rejects.toThrow('NOT_FOUND')
    await expect(runtime.being.delete('Nova')).rejects.toThrow('LAST_BEING')
    const reopened = client.openLibrary(dir, {}, dir)
    try {
      expect(reopened.list().map((item) => item.name)).toEqual(['Nova'])
      expect(reopened.sessions('River').list()).toEqual([])
      expect(reopened.memo.inspect('River', 's1')).toEqual({ memos: [], activeCount: 0, doneCount: 0 })
      expect(reopened.memo.inspect('Nova', 's1').memos).toHaveLength(1)
    } finally {
      reopened.close()
    }
  } finally {
    await server.close()
  }
})

test('runtime IPC delete retires an active A2A channel turn and closes its guest', async () => {
  const dir = home()
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  seed(library, 'River')
  seed(library, 'Nova')
  library.close()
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
  const transport = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
        once: true,
      })
    }),
  )
  const server = await client.listenRuntime(
    dir,
    { FRIDAY_BEING_CRITIC_TOKENS: '0', FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000' },
    transport as unknown as typeof fetch,
    adapter,
  )
  const runtime = client.runtimeClient(dir)
  try {
    await runtime.call({
      op: 'channels',
      scope: 'device',
      owner: 'owner',
      entries: [{ identity: identity('River'), model, cwd: dir, config: {} }],
    })
    const pending = port
      .receive(
        'peer',
        JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'SendMessage',
          params: { message: { role: 'ROLE_USER', messageId: 'msg', parts: [{ text: 'hello' }] } },
        }),
        '1.0',
      )
      .catch(() => undefined)
    await vi.waitFor(() => expect(transport).toHaveBeenCalled())
    const summary = await runtime.being.delete('River')
    await pending
    expect(summary.name).toBe('River')
    expect(summary.removed.memos).toBe(1)
    expect(await runtime.lifecycle.status('River')).toMatchObject({ focus: [], events: [] })
    const reopened = client.openLibrary(dir, {}, dir)
    try {
      expect(reopened.list().map((item) => item.name)).toEqual(['Nova'])
      expect(reopened.memo.inspect('River', 's1').memos).toEqual([])
    } finally {
      reopened.close()
    }
  } finally {
    await server.close()
  }
})

test('runtime IPC delete cancels an active group wake, keeps unread group message and clears lifecycle', async () => {
  const dir = home()
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  seed(library, 'River')
  seed(library, 'Nova')
  library.close()
  const base = 'http://group-bridge.test/local/v1/group-bridge'
  const bridge = new InMemoryGroupBridge({ id: 'River', name: 'River' }, { now: () => 100 })
  const group = bridge.create('Team', ['bob', 'owner'])
  let modelCalls = 0
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const textUrl = String(url)
    if (!textUrl.startsWith(base)) {
      modelCalls++
      if (modelCalls === 1) return answer('seed')
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        })
      })
    }
    const parsed = new URL(textUrl)
    const path = parsed.pathname.slice(new URL(base).pathname.length)
    const method = init?.method ?? 'GET'
    if (path === '/pending' && method === 'GET') return Response.json(bridge.pending())
    if (path === '/groups' && method === 'POST') return Response.json(bridge.create('Team', ['bob']))
    const match = /^\/groups\/([^/]+)\/(members|messages)$/u.exec(path)
    if (match) {
      const id = decodeURIComponent(match[1]!)
      if (match[2] === 'members' && method === 'GET') return Response.json(bridge.members(id))
      if (match[2] === 'messages' && method === 'POST') return Response.json(bridge.send(id, 'x'))
      if (match[2] === 'messages' && method === 'GET')
        return Response.json(bridge.read(id, parsed.searchParams.get('before') ?? undefined))
    }
    throw Error('UNKNOWN_GROUP_ROUTE ' + method + ' ' + path)
  })
  const env = {
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_GROUP_BRIDGE_URL: base,
    FRIDAY_BEING_GROUP_BRIDGE_TOKEN: 'secret',
    FRIDAY_BEING_GROUP_BRIDGE_BEING: 'River',
    FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000',
  }
  const rt = client.openRuntime(dir, env, transport as unknown as typeof fetch)
  try {
    await rt.submit({
      name: 'River',
      session: 'desk',
      id: 'seed',
      identity: identity('River'),
      model,
      cwd: dir,
      message: 'hello',
    })
    bridge.receive(group.id, { senderId: 'bob', text: '@River urgent', mentions: ['River'] })
    const tick = rt.lifecycleTick()
    await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(2))
    const summary = await rt.deleteBeing('River')
    await tick
    expect(summary).toMatchObject({ name: 'River', deleted: true })
    expect(summary.removed.lifecycleFocus).toBe(0)
    expect(summary.removed.lifecycleEvents).toBeGreaterThan(0)
    expect(bridge.pending()).toHaveLength(1)
    const reopened = client.openLibrary(dir, {}, dir)
    try {
      expect(reopened.list().map((item) => item.name)).toEqual(['Nova'])
      expect(reopened.sessions('River').list()).toEqual([])
      expect(reopened.memo.inspect('River', 's1').memos).toEqual([])
      expect(reopened.memo.inspect('Nova', 's1').memos).toHaveLength(1)
    } finally {
      reopened.close()
    }
    expect(rt.lifecycleStatus('River')).toMatchObject({ focus: [], events: [] })
  } finally {
    await rt.close()
  }
})

test('library.delete routes through a live runtime over IPC', async () => {
  const dir = home()
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  seed(library, 'River')
  seed(library, 'Nova')
  const transport = vi.fn<typeof fetch>()
  const server = await client.listenRuntime(
    dir,
    { FRIDAY_BEING_CRITIC_TOKENS: '0', FRIDAY_BEING_LIFECYCLE_INTERVAL_MS: '60000' },
    transport,
  )
  try {
    const summary = await library.delete('River')
    expect(summary).toMatchObject({ name: 'River', deleted: true, removed: { identity: 1, memos: 1 } })
    expect(library.list().map((item) => item.name)).toEqual(['Nova'])
    await expect(library.delete('River')).rejects.toThrow('NOT_FOUND')
  } finally {
    library.close()
    await server.close()
  }
})
