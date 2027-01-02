import { expect, test, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createTurnQueue, type ModelProvider } from '@kinyo/harness'
import {
  MAX_POLL_MS,
  MIN_POLL_MS,
  createWake,
  fallbackFocus,
  openFocus,
  pendingFingerprint,
  pollDelay,
  subconscious,
  type PendingItem,
} from '../../packages/being/src/focus.js'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'
import type { Memo } from '../../packages/being/src/memo.js'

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
    {
      session: 'b',
      priority: 3,
      summary: 'hello',
      suggestion: 'respond now',
      memories: ['m1', 'm2', 'm3'],
      scores: { interest: 1, saturation: 0, relevance: 1 },
      pollAfterMs: 0,
      nextCheckAt: 50,
    },
    {
      session: 'a',
      priority: 2,
      summary: 'hello',
      suggestion: 'review when free',
      memories: ['m1', 'm2', 'm3'],
      scores: { interest: 0.7, saturation: 0.1, relevance: 0.7 },
      pollAfterMs: 53400,
      nextCheckAt: 53450,
    },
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
    a: {
      globalNotes: ['shared'],
      slice: {
        session: 'a',
        priority: 2,
        summary: 'A summary',
        suggestion: 'A action',
        memories: ['ma'],
        scores: { interest: 0.7, saturation: 0.1, relevance: 0.7 },
        pollAfterMs: 53400,
        nextCheckAt: 53500,
      },
    },
    b: {
      globalNotes: ['shared'],
      slice: {
        session: 'b',
        priority: 1,
        summary: 'B summary',
        suggestion: 'B action',
        memories: ['mb'],
        scores: { interest: 0.9, saturation: 0.4, relevance: 0.5 },
        pollAfterMs: 55200,
        nextCheckAt: 55300,
      },
    },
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


test('pollDelay maps scores to 30s-2min and clamps bad values', () => {
  expect(pollDelay({ interest: 1, saturation: 0, relevance: 1 })).toBe(MIN_POLL_MS)
  expect(pollDelay({ interest: 0, saturation: 1, relevance: 0 })).toBe(MAX_POLL_MS)
  expect(pollDelay({ interest: 9, saturation: -3, relevance: 5 })).toBe(MIN_POLL_MS)
  expect(pollDelay({ interest: -2, saturation: 4, relevance: -1 })).toBe(MAX_POLL_MS)
  expect(pollDelay({ interest: Number.NaN, saturation: Number.NaN, relevance: Number.NaN })).toBe(102000)
  const mid = pollDelay({ interest: 0.5, saturation: 0.4, relevance: 0.5 })
  expect(mid).toBeGreaterThan(MIN_POLL_MS)
  expect(mid).toBeLessThan(MAX_POLL_MS)
  const hot = fallbackFocus([item({ kind: 'group', interest: 1, saturation: 0, relevance: 1 })], { now: () => 1000 })
  expect(hot.sessions[0]).toMatchObject({
    pollAfterMs: MIN_POLL_MS,
    nextCheckAt: 1000 + MIN_POLL_MS,
    scores: { interest: 1, saturation: 0, relevance: 1 },
  })
  const saturated = fallbackFocus([item({ kind: 'group', interest: 0.2, saturation: 1, relevance: 0.2 })], { now: () => 1000 })
  expect(saturated.sessions[0]!.pollAfterMs).toBeGreaterThan(hot.sessions[0]!.pollAfterMs)
  expect(saturated.sessions[0]!.pollAfterMs).toBeLessThanOrEqual(MAX_POLL_MS)
  expect(saturated.sessions[0]!.nextCheckAt).toBe(1000 + saturated.sessions[0]!.pollAfterMs)
})

test('subconscious focus validates scores and clamps nextCheckAt/pollAfterMs', async () => {
  const pending = [
    item({ session: 'a', kind: 'group' }),
    item({ session: 'b', kind: 'group' }),
    item({ session: 'c', urgent: true }),
    item({ session: 'd', kind: 'group' }),
    item({ session: 'e', kind: 'group' }),
  ]
  const raw = JSON.stringify({
    globalNotes: [],
    defer: [],
    sessions: [
      { session: 'a', priority: 1, summary: 'a', suggestion: 'x', memories: [], scores: { interest: 1, saturation: 0, relevance: 1 }, pollAfterMs: 1 },
      { session: 'b', priority: 1, summary: 'b', suggestion: 'x', memories: [], scores: { interest: 0, saturation: 1, relevance: 0 }, nextCheckAt: 10 },
      { session: 'c', priority: 3, summary: 'c', suggestion: 'x', memories: [], pollAfterMs: 60000 },
      { session: 'd', priority: 1, summary: 'd', suggestion: 'x', memories: [], scores: { interest: 'bad' }, pollAfterMs: 999999 },
      { session: 'e', priority: 1, summary: 'e', suggestion: 'x', memories: [], scores: [] },
    ],
  })
  const focus = await subconscious({ provider: reply(raw), pending, now: () => 1000 })
  expect(focus.sessions.find((slice) => slice.session === 'a')).toMatchObject({
    pollAfterMs: MIN_POLL_MS,
    nextCheckAt: 1000 + MIN_POLL_MS,
    scores: { interest: 1, saturation: 0, relevance: 1 },
  })
  expect(focus.sessions.find((slice) => slice.session === 'b')).toMatchObject({
    pollAfterMs: MIN_POLL_MS,
    nextCheckAt: 1000 + MIN_POLL_MS,
    scores: { interest: 0, saturation: 1, relevance: 0 },
  })
  expect(focus.sessions.find((slice) => slice.session === 'c')).toMatchObject({ pollAfterMs: 0, nextCheckAt: 1000 })
  expect(focus.sessions.find((slice) => slice.session === 'd')).toMatchObject({
    pollAfterMs: MAX_POLL_MS,
    nextCheckAt: 1000 + MAX_POLL_MS,
    scores: { interest: 0.5, saturation: 0.4, relevance: 0.5 },
  })
  expect(focus.sessions.find((slice) => slice.session === 'e')).toMatchObject({
    pollAfterMs: 73200,
    nextCheckAt: 74200,
    scores: { interest: 0.5, saturation: 0.4, relevance: 0.5 },
  })
})

test('scheduled wakes wait until nextCheckAt and reuse cached focus', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 1000
  const focus = openFocus(db, 'space', () => now)
  const pending = [item({ session: 'g', kind: 'group', interest: 0.9 })]
  const draft = JSON.stringify({
    globalNotes: [],
    defer: [],
    sessions: [{ session: 'g', priority: 1, summary: 'later', suggestion: 'reply', memories: [], pollAfterMs: 60000 }],
  })
  const inner = reply(draft)
  const provider = vi.fn(inner.generate.bind(inner))
  const run = vi.fn(async () => 'ok')
  const wake = createWake({
    name: 'Friday',
    pending: () => pending,
    focus,
    provider: { generate: provider },
    run,
    now: () => now,
    schedule: true,
  })
  expect(await wake.wake()).toEqual({ woke: true, sessions: [], urgent: [] })
  expect(run).not.toHaveBeenCalled()
  expect(focus.read()!.sessions[0]!.nextCheckAt).toBe(61000)
  expect(provider).toHaveBeenCalledOnce()
  now = 60999
  await wake.wake()
  expect(run).not.toHaveBeenCalled()
  expect(provider).toHaveBeenCalledOnce()
  now = 61000
  expect(await wake.wake()).toEqual({ woke: true, sessions: ['g'], urgent: [] })
  expect(run).toHaveBeenCalledOnce()
  expect(provider).toHaveBeenCalledOnce()
})


const memo = (over: Partial<Memo> = {}): Memo => ({
  id: 'm1',
  being: 'Rio',
  scope: 'session',
  title: '会议准备',
  notes: '',
  status: 'todo',
  priority: 2,
  due: null,
  tags: [],
  links: [],
  session_id: null,
  created_at: 1,
  updated_at: 1,
  completed_at: null,
  ...over,
})

test('active memos are injected into matching focus slices and globalNotes, excluding done/archived', () => {
  const pending = [item({ session: 'group:g1', kind: 'group' })]
  const memos = [
    memo({ id: 'm1', session_id: 'group:g1', title: '会议准备', tags: ['pinned'], due: '2027-01-03' }),
    memo({ id: 'm2', session_id: 'other', title: '其他会话任务', status: 'doing' }),
    memo({ id: 'm3', status: 'done', title: '完成' }),
    memo({ id: 'm4', status: 'archived', title: '归档' }),
    memo({ id: 'm5', scope: 'being', session_id: null, title: '全局任务' }),
    memo({ id: 'm6', session_id: null, title: '无会话会话任务' }),
  ]
  const focus = fallbackFocus(pending, { now: () => 100, ttlMs: 1000, memos })
  expect(focus.fingerprint).toBe(pendingFingerprint(pending, memos))
  expect(focus.fingerprint).not.toBe(pendingFingerprint(pending))
  expect(focus.sessions[0]!.memories[0]).toContain('会议准备')
  expect(focus.sessions[0]!.memories[0]).toContain('pinned')
  expect(focus.globalNotes.join('\n')).toContain('全局任务')
  expect(focus.globalNotes.join('\n')).toContain('[being]')
  expect(JSON.stringify(focus)).not.toContain('其他会话任务')
  expect(JSON.stringify(focus)).not.toContain('无会话会话任务')
  expect(JSON.stringify(focus)).not.toContain('完成')
  expect(JSON.stringify(focus)).not.toContain('归档')
  expect(fallbackFocus(pending, { now: () => 100, memos: [memo({ scope: 'being', title: '全局变化' })] }).fingerprint)
    .not.toBe(pendingFingerprint(pending, [memo({ scope: 'being', title: '全局变化', status: 'done' })]))
  expect(pendingFingerprint(pending, [memo({ id: 'x', scope: 'session', session_id: 'group:g1' })]))
    .not.toBe(pendingFingerprint(pending, [memo({ id: 'x', scope: 'being', session_id: 'group:g1' })]))

  // Duplicate memo lines are not repeated; slice memories cap at 6 and globalNotes cap at 12.
  const many = [
    ...Array.from({ length: 9 }, (_, i) => memo({ id: 's' + i, title: 'slice' + i, session_id: 'group:g1' })),
    ...Array.from({ length: 15 }, (_, i) => memo({ id: 'g' + i, scope: 'being', title: 'global' + i })),
    memo({ id: 's0', title: 'slice0', session_id: 'group:g1' }),
    memo({ id: 's5', title: 'slice5', session_id: 'group:g1' }),
    memo({ id: 'g0', scope: 'being', title: 'global0' }),
  ]
  const capped = fallbackFocus(pending, { now: () => 100, memos: many })
  expect(capped.sessions[0]!.memories).toHaveLength(6)
  expect(capped.globalNotes).toHaveLength(12)
})

test('subconscious receives active memos and model focus still includes them deterministically', async () => {
  const pending = [item({ session: 'group:g1', kind: 'group' })]
  const memos = [
    memo({ id: 'm1', session_id: 'group:g1', title: '会议准备', due: '2027-01-03' }),
    memo({ id: 'm2', scope: 'being', title: '全局任务', status: 'doing' }),
    memo({ id: 'm3', title: '完成', status: 'done' }),
  ]
  let seen: any
  const provider: ModelProvider = {
    async *generate(input) {
      seen = input
      yield {
        type: 'completed',
        reply: {
          kind: 'text',
          text: JSON.stringify({
            globalNotes: ['model note'],
            defer: [],
            sessions: [{ session: 'group:g1', priority: 1, summary: 's', suggestion: 'reply', memories: ['m'], pollAfterMs: 60000 }],
          }),
        },
        usage: 1,
      }
    },
  }
  const focus = await subconscious({ provider, pending, memos, now: () => 1000, ttlMs: 5000 })
  expect(seen.system).toContain('Active memos are high-priority commitments')
  expect(JSON.stringify(seen.user)).toContain('会议准备')
  expect(JSON.stringify(seen.user)).toContain('全局任务')
  expect(JSON.stringify(seen.user)).not.toContain('完成')
  expect(focus.sessions[0]!.memories[0]).toContain('会议准备')
  expect(focus.globalNotes.join('\n')).toContain('全局任务')
  expect(focus.globalNotes).toContain('model note')
  expect(focus.fingerprint).toBe(pendingFingerprint(pending, memos))
})

test('changing a memo status invalidates cached focus and removes completed memos', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 1000
  const focus = openFocus(db, 'space', () => now)
  const pending = [item({ session: 'g', kind: 'group', interest: 0.9 })]
  const active = [memo({ id: 'm1', title: '要做的事', session_id: 'g' })]
  let calls = 0
  const provider: ModelProvider = {
    async *generate() {
      calls++
      yield {
        type: 'completed',
        reply: {
          kind: 'text',
          text: JSON.stringify({
            globalNotes: [],
            defer: [],
            sessions: [{ session: 'g', priority: 1, summary: 'later', suggestion: 'reply', memories: [], pollAfterMs: 60000 }],
          }),
        },
        usage: 1,
      }
    },
  }
  const run = vi.fn(async () => 'ok')
  const wake = createWake({
    name: 'Friday',
    pending: () => pending,
    focus,
    provider,
    memos: active,
    run,
    now: () => now,
    schedule: true,
  })
  await wake.wake()
  expect(calls).toBe(1)
  expect(focus.read()!.sessions[0]!.memories.join('\n')).toContain('要做的事')
  // Same pending and memos reuse cache.
  now = 61000
  await wake.wake()
  expect(calls).toBe(1)
  // Completing the memo changes the fingerprint and rebuilds focus without it.
  const completed = [{ ...active[0]!, status: 'done' as const }]
  const wakeDone = createWake({
    name: 'Friday',
    pending: () => pending,
    focus,
    provider,
    memos: completed,
    run,
    now: () => now,
    schedule: true,
  })
  await wakeDone.wake()
  expect(calls).toBe(2)
  expect(focus.read()!.sessions[0]!.memories.join('\n')).not.toContain('要做的事')
})
