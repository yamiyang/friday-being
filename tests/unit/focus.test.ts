import { expect, test, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createTurnQueue, type ModelProvider } from '@kinyo/harness'
import {
  createWake,
  fallbackFocus,
  openFocus,
  pendingFingerprint,
  subconscious,
  type PendingItem,
} from '../../packages/being/src/focus.js'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const item = (over: Partial<PendingItem> = {}): PendingItem => ({
  session: 's1',
  kind: 'a2a',
  text: 'hello',
  at: 10,
  ...over,
})
function reply(text: string): ModelProvider {
  return {
    async *generate() {
      yield { type: 'completed', reply: { kind: 'text', text }, usage: 1 }
    },
  }
}
function events(...items: unknown[]): ModelProvider {
  return {
    async *generate() {
      for (const event of items) yield event as never
    },
  }
}

test('pendingFingerprint and fallbackFocus group by session priority', () => {
  const pending = [
    item({ session: 'b', at: 2 }),
    item({ session: 'a', at: 5 }),
    item({ session: 'a', at: 3, kind: 'group' }),
    item({ session: 'b', at: 4, kind: 'todo' }),
    item({ session: 'b', at: 5, urgent: true }),
    item({ session: 'b', at: 6, kind: 'group' }),
  ]
  expect(pendingFingerprint(pending)).toEqual(expect.any(String))
  expect(pendingFingerprint(pending)).toBe(pendingFingerprint([...pending].reverse()))
  const focus = fallbackFocus(pending, { memory: ['m1', 'm2', 'm3', 'm4'], now: () => 50, ttlMs: 100 })
  expect(focus.expiresAt).toBe(150)
  expect(focus.fingerprint).toBe(pendingFingerprint(pending))
  expect(focus.sessions).toEqual([
    { session: 'b', priority: 3, summary: 'hello', suggestion: 'respond now', memories: ['m1', 'm2', 'm3'] },
    { session: 'a', priority: 2, summary: 'hello', suggestion: 'review when free', memories: ['m1', 'm2', 'm3'] },
  ])
  const group = fallbackFocus([item({ kind: 'group', priority: 'urgent' })])
  expect(group.sessions[0]).toMatchObject({ priority: 3, suggestion: 'respond now' })
  const normalGroup = fallbackFocus([item({ kind: 'group' })])
  expect(normalGroup.sessions[0]).toMatchObject({ priority: 1, suggestion: 'consider replying' })
})

test('subconscious uses the auxiliary model and validates focus JSON', async () => {
  const pending = [item({ session: 'a' }), item({ session: 'b', kind: 'group' })]
  const valid = JSON.stringify({
    globalNotes: ['keep calm'],
    defer: ['b'],
    sessions: [
      { session: 'a', priority: 9, summary: 's', suggestion: 'x', memories: ['m'] },
      { session: 'a', priority: -2, summary: 's', suggestion: 'x', memories: [] },
    ],
  })
  const focus = await subconscious({
    provider: reply(valid),
    pending,
    memory: ['m'],
    psyche: { mood: 1 },
    now: () => 10,
    ttlMs: 50,
  })
  expect(focus).toMatchObject({
    expiresAt: 60,
    globalNotes: ['keep calm'],
    defer: ['b'],
    fingerprint: pendingFingerprint(pending),
  })
  expect(focus.sessions.map((slice) => slice.priority)).toEqual([3, 0])
  const fallback = await subconscious({ pending, now: () => 1 })
  expect(fallback.sessions).toHaveLength(2)
  expect((await subconscious({ provider: reply(valid), pending })).sessions).toHaveLength(2)
  expect((await subconscious({ provider: reply(valid), pending: [], now: () => 1 })).sessions).toEqual([])
})

test('subconscious rejects malformed model output and falls back', async () => {
  const pending = [item({ session: 'a' })]
  const bad = [
    'not json',
    'null',
    '[]',
    '"x"',
    JSON.stringify({ globalNotes: 1, defer: [], sessions: [] }),
    JSON.stringify({ globalNotes: [1], defer: [], sessions: [] }),
    JSON.stringify({ globalNotes: [], defer: 1, sessions: [] }),
    JSON.stringify({ globalNotes: [], defer: [1], sessions: [] }),
    JSON.stringify({ globalNotes: [], defer: [], sessions: 1 }),
    JSON.stringify({ globalNotes: [], defer: [], sessions: [] }),
    JSON.stringify({ globalNotes: [], defer: [], sessions: [null, [], 'x'] }),
    JSON.stringify({
      globalNotes: [],
      defer: [],
      sessions: [
        { session: 'unknown', summary: 's', suggestion: 'x', memories: [], priority: 1 },
        { session: 'a', summary: 1, suggestion: 'x', memories: [], priority: 1 },
        { session: 'a', summary: 's', suggestion: 1, memories: [], priority: 1 },
        { session: 'a', summary: 's', suggestion: 'x', memories: 'no', priority: 1 },
        { session: 'a', summary: 's', suggestion: 'x', memories: [1], priority: 1 },
        { session: 'a', summary: 's', suggestion: 'x', memories: [], priority: 'x' },
      ],
    }),
  ]
  for (const raw of bad) {
    const focus = await subconscious({ provider: reply(raw), pending, now: () => 1 })
    expect(focus.sessions[0]!.summary).toBe('hello')
  }
  expect((await subconscious({ provider: events({ type: 'error', code: 'X' }), pending, now: () => 1 })).sessions[0]!.summary).toBe('hello')
  expect((await subconscious({ provider: events({ type: 'tool.delta', fragment: 'x' }), pending, now: () => 1 })).sessions[0]!.summary).toBe('hello')
  expect((await subconscious({ provider: events({ type: 'usage', input: 1 }), pending, now: () => 1 })).sessions[0]!.summary).toBe('hello')
  expect((await subconscious({ provider: reply('x') as never, pending, now: () => 1 })).sessions[0]!.summary).toBe('hello')
  const toolReply: ModelProvider = {
    async *generate() {
      yield { type: 'completed', reply: { kind: 'tool', action: { name: 'x', args: {} } }, usage: 1 }
    },
  }
  expect((await subconscious({ provider: toolReply, pending, now: () => 1 })).sessions[0]!.summary).toBe('hello')
  const throwing: ModelProvider = {
    async *generate() {
      throw Error('boom')
    },
  }
  expect((await subconscious({ provider: throwing, pending, now: () => 1 })).sessions[0]!.summary).toBe('hello')
  const hanging: ModelProvider = {
    async *generate() {
      await new Promise(() => {})
      yield { type: 'completed', reply: { kind: 'text', text: '{}' }, usage: 1 }
    },
  }
  const timed = await subconscious({ provider: hanging, pending, now: () => 1, timeoutMs: 5 })
  expect(timed.sessions[0]!.summary).toBe('hello')
})

test('openFocus persists revisions, expires and clears focus', () => {
  const db = new DatabaseSync(':memory:')
  let now = 10
  const store = openFocus(db, 'space', () => now)
  expect(store.read()).toBeUndefined()
  const draft = fallbackFocus([item()], { now: () => now, ttlMs: 100 })
  const first = store.save(draft)
  expect(first).toMatchObject({ revision: 1, updatedAt: 10 })
  expect(store.read()).toEqual(first)
  const second = store.save(draft)
  expect(second.revision).toBe(2)
  now = 200
  expect(store.read()).toBeUndefined()
  now = 10
  db.prepare('UPDATE focus_v1 SET expires_at=999,payload=? WHERE space=?').run(
    JSON.stringify({ ...first, version: 2 }),
    'space',
  )
  expect(store.read()).toBeUndefined()
  db.prepare('UPDATE focus_v1 SET payload=? WHERE space=?').run('{bad', 'space')
  expect(store.read()).toBeUndefined()
  store.clear()
  expect(store.read()).toBeUndefined()
})

test('createWake does nothing without pending items or interest', async () => {
  const db = new DatabaseSync(':memory:')
  const focus = openFocus(db, 'space', () => 1)
  const run = vi.fn(async () => 'ok')
  const wake = createWake({ name: 'Friday', pending: () => [], focus, run })
  expect(await wake.wake()).toEqual({ woke: false, sessions: [], urgent: [] })
  wake.close()
  expect(await wake.wake()).toEqual({ woke: false, sessions: [], urgent: [] })
  const low = createWake({
    name: 'Friday',
    pending: () => [
      item({ kind: 'group', interest: 0.2 }),
      item({ kind: 'group', session: 's2', interest: undefined }),
    ],
    focus,
    run,
  })
  expect(await low.wake()).toEqual({ woke: false, sessions: [], urgent: [] })
  expect(run).not.toHaveBeenCalled()
})

test('urgent wakes use the fast path without waiting for subconscious', async () => {
  const db = new DatabaseSync(':memory:')
  const focus = openFocus(db, 'space', () => 1)
  const run = vi.fn(async (_item: PendingItem, _focus: unknown) => 'ok')
  const provider = vi.fn(() => {
    throw Error('must not be called')
  }) as unknown as ModelProvider
  const wake = createWake({
    name: 'Friday',
    pending: () => [item({ urgent: true, text: '@Friday' })],
    focus,
    provider,
    run,
    now: () => 1,
  })
  const result = await wake.wake()
  expect(result).toEqual({ woke: true, sessions: ['s1'], urgent: ['s1'] })
  expect(run).toHaveBeenCalledOnce()
  expect(run.mock.calls[0]![1]).toMatchObject({ globalNotes: [], slice: { session: 's1' } })
  expect(focus.read()).toBeUndefined()
  const cached = focus.save({
    ...fallbackFocus([item({ urgent: true })], { now: () => 1 }),
    globalNotes: ['cached note'],
  })
  const again = createWake({
    name: 'Friday',
    pending: () => [item({ urgent: true })],
    focus,
    provider,
    run,
    now: () => 1,
  })
  await again.wake()
  expect(run.mock.calls[1]![1]).toMatchObject({ globalNotes: ['cached note'], slice: { session: 's1' } })
  expect(cached.revision).toBe(1)
  const slow = createWake({
    name: 'Friday',
    pending: () => [item({ urgent: true, session: 's9' })],
    focus,
    run: async () => 'slow',
    queue: createTurnQueue({ concurrency: 1 }),
    now: () => 1,
  })
  expect(await slow.wake({ wait: false })).toMatchObject({ woke: true, sessions: ['s9'] })
})

test('normal wakes run subconscious once, persist focus and isolate sessions', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 100
  const focus = openFocus(db, 'space', () => now)
  const pending = [
    item({ session: 'a', text: 'from a' }),
    item({ session: 'b', kind: 'group', text: 'from b', interest: 0.9 }),
    item({ session: 'c', text: 'deferred' }),
  ]
  const draft = JSON.stringify({
    globalNotes: ['shared'],
    defer: ['c'],
    sessions: [
      { session: 'a', priority: 2, summary: 'A summary', suggestion: 'A action', memories: ['ma'] },
      { session: 'b', priority: 1, summary: 'B summary', suggestion: 'B action', memories: ['mb'] },
    ],
  })
  const generate = vi.fn(() => reply(draft).generate.bind(reply(draft)))
  const provider: ModelProvider = { generate: (...args) => generate()(...args) }
  const seen: Record<string, unknown> = {}
  const run = vi.fn(async (pendingItem: PendingItem, wakeFocus: unknown) => {
    seen[pendingItem.session] = wakeFocus
    return 'done'
  })
  const wake = createWake({
    name: 'Friday',
    pending: () => pending,
    focus,
    provider,
    memory: ['mem'],
    psyche: () => ({ mood: 'ok' }),
    run,
    now: () => now,
    ttlMs: 100,
  })
  const first = await wake.wake()
  expect(first).toEqual({ woke: true, sessions: ['a', 'b'], urgent: [] })
  expect(seen).toEqual({
    a: { globalNotes: ['shared'], slice: { session: 'a', priority: 2, summary: 'A summary', suggestion: 'A action', memories: ['ma'] } },
    b: { globalNotes: ['shared'], slice: { session: 'b', priority: 1, summary: 'B summary', suggestion: 'B action', memories: ['mb'] } },
  })
  expect(generate).toHaveBeenCalledOnce()
  const stored = focus.read()!
  expect(stored.revision).toBe(1)
  expect(stored.updatedAt).toBe(100)
  await wake.wake()
  expect(generate).toHaveBeenCalledOnce()
  now = 250
  await wake.wake()
  expect(generate).toHaveBeenCalledTimes(2)
  expect(focus.read()!.revision).toBe(2)
  expect(run).toHaveBeenCalledTimes(6)
})

test('normal wakes fall back per session when the focus omits a session', async () => {
  const db = new DatabaseSync(':memory:')
  const focus = openFocus(db, 'space', () => 1)
  const pending = [item({ session: 'a' }), item({ session: 'b', kind: 'todo' })]
  const draft = JSON.stringify({
    globalNotes: [],
    defer: [],
    sessions: [{ session: 'a', priority: 2, summary: 'A', suggestion: 'x', memories: [] }],
  })
  const seen: Record<string, unknown> = {}
  const wake = createWake({
    name: 'Friday',
    pending: () => pending,
    focus,
    provider: reply(draft),
    run: async (pendingItem, wakeFocus) => {
      seen[pendingItem.session] = wakeFocus
      return 'ok'
    },
    now: () => 1,
    timeoutMs: 50,
    ttlMs: 50,
  })
  await wake.wake()
  expect(seen.b).toMatchObject({ slice: { session: 'b', summary: 'hello' } })
  const failing: ModelProvider = {
    async *generate() {
      throw Error('down')
    },
  }
  const fallbackWake = createWake({
    name: 'Friday',
    pending: () => [item({ session: 'z' })],
    focus,
    provider: failing,
    run: async () => 'ok',
    now: () => 1,
  })
  await fallbackWake.wake()
  expect(focus.read()!.sessions[0]!.session).toBe('z')
})

test('a wake turn receives its focus slice and plugin tools without mixing sessions', async () => {
  const db = new DatabaseSync(':memory:')
  const scope = { tenant: 'local', owner: 'self', id: 'friday' }
  const tools = [
    {
      name: 'being.groups',
      version: '1',
      tools: [
        {
          name: 'group.members',
          description: 'members',
          fields: ['group'],
          write: false,
          approval: false,
          execute: () => '{}',
        },
      ],
    },
  ]
  const person = openBeing(db, {
    scope,
    identity: { name: 'Friday', gender: '', persona: '' },
    now: () => 1,
    allowance: { interactive: 4096 },
    tools,
  })
  const model = script('a', 'b', 'c')
  await person.send(
    { audience: 'owner', session: 'one', user: 'hi', event: '1', focus: 'slice-one global' },
    model.provider,
  )
  await person.send(
    { audience: 'owner', session: 'two', user: 'hi', event: '2', focus: 'slice-two global' },
    model.provider,
  )
  await person.send({ audience: 'owner', session: 'one', user: 'again', event: '3' }, model.provider)
  expect(model.inputs[0]!.tools).toContain('group.members')
  expect(model.inputs[0]!.context).toContain('slice-one global')
  expect(model.inputs[0]!.context).not.toContain('slice-two')
  expect(model.inputs[1]!.context).toContain('slice-two global')
  expect(model.inputs[1]!.previous).toEqual([])
  expect(model.inputs[2]!.context).not.toContain('slice-one')
  expect(model.inputs[2]!.previous).toHaveLength(1)
  model.verify()
})
