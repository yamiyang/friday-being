import { expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { ChatInput, ModelEvent, ModelProvider } from '@kinyo/harness'
import { openBeing } from '../../packages/being/src/index.js'

const scope = { tenant: 'org', owner: 'self', id: 'alice' }
const options = {
  scope,
  now: () => 1,
  allowance: { interactive: 10_000_000 },
  maxOutput: 2048,
  context: 12000,
}
const turn = { session: 's', audience: 'owner' } as const
const claim = {
  event: 'e0',
  id: 'm',
  source: 'src',
  label: 'plan',
  detail: 'detail',
  expected: 0,
  status: 'claim',
} as const
const idle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

type Summary = (
  input: ChatInput,
  signal: AbortSignal,
) => AsyncIterable<ModelEvent> | string | undefined
function model(summary?: Summary) {
  const inputs: ChatInput[] = []
  const notes: ChatInput[] = []
  const provider: ModelProvider = {
    async *generate(input, request) {
      if (input.purpose === 'compaction') {
        notes.push(input)
        const result = summary ? summary(input, request.signal) : 'BG NOTE'
        if (result === undefined) return
        if (typeof result === 'string') {
          yield { type: 'completed', usage: 11, reply: { kind: 'text', text: result } }
          return
        }
        yield* result
        return
      }
      inputs.push(input)
      yield { type: 'completed', usage: 1, reply: { kind: 'text', text: 'ans ' + 'a'.repeat(400) } }
    },
  }
  return { provider, inputs, notes }
}
const send = (
  person: ReturnType<typeof openBeing>,
  provider: ModelProvider,
  i: number,
  display?: Parameters<typeof person.send>[4],
) =>
  person.send(
    { ...turn, event: 'e' + i, user: 'q'.repeat(400) },
    provider,
    undefined,
    undefined,
    display,
  )
/** Seven turns leave the next turn just past the early watermark after it finishes. */
async function seeded() {
  const db = new DatabaseSync(':memory:')
  const first = openBeing(db, { ...options, backgroundCompaction: false })
  const m = model()
  for (let i = 1; i <= 7; i++) expect((await send(first, m.provider, i)).status).toBe('completed')
  return { db, first, m }
}
const count = (db: DatabaseSync, table: string) =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n)

test('summaries are prepared between turns and swapped in without a blocking notice', async () => {
  const db = new DatabaseSync(':memory:')
  const m = model()
  const person = openBeing(db, options)
  const events: { type: string; text?: string }[] = []
  for (let i = 1; i <= 12; i++) {
    const result = await send(person, m.provider, i, {
      onEvent: (event) => events.push({ ...event }),
    })
    expect(result).toMatchObject({ status: 'completed', usage: 1 })
    await idle()
  }
  expect(m.notes.length).toBeGreaterThan(0)
  expect(count(db, 'block_v1')).toBeGreaterThan(0)
  expect(events.filter((e) => e.type === 'system')).toEqual([])
  expect(m.inputs.at(-1)!.context).toContain('BG NOTE')
  expect(m.notes.every((n) => n.purpose === 'compaction' && n.tools!.length === 0)).toBe(true)
  expect(person.balance().interactive).toBe(10_000_000 - 12 - 11 * m.notes.length)
  expect(person.balance().pending).toBeNull()
  expect(person.holds()).toEqual([])
  await person.drain()
  db.close()
})

test('the prepared summary reaches the next request and its charges are settled', async () => {
  const db = new DatabaseSync(':memory:')
  const m = model()
  const person = openBeing(db, options)
  // Turn eight crosses the watermark only after it finishes, so preparation starts afterwards.
  for (let i = 1; i <= 7; i++) await send(person, m.provider, i)
  expect(m.notes).toEqual([])
  const turnEight = await send(person, m.provider, 8)
  expect(turnEight).toMatchObject({ status: 'completed', usage: 1 })
  await idle()
  expect(m.notes).toHaveLength(1)
  expect(count(db, 'block_v1')).toBe(1)
  expect(person.balance().interactive).toBe(10_000_000 - 8 - 11)
  await person.drain()
  db.close()
})

test('closing drains a summary in flight and charges the attempted call', async () => {
  const { db, first } = await seeded()
  let seen: AbortSignal | undefined
  const m = model((_, signal) => {
    seen = signal
    return (async function* () {
      await new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    })()
  })
  const person = openBeing(db, options)
  await send(person, m.provider, 8)
  await idle()
  expect(seen).toBeDefined()
  const before = person.balance().interactive
  await person.drain()
  expect(seen!.aborted).toBe(true)
  expect(person.balance().interactive).toBe(before)
  expect(person.balance().pending).toBeNull()
  expect(person.holds()).toEqual([])
  expect(count(db, 'block_v1')).toBe(0)
  await first.drain()
  db.close()
})

test('ending a session before preparation starts makes no summary call', async () => {
  const { db, first } = await seeded()
  const m = model()
  const person = openBeing(db, { ...options, context: 12500 })
  // Turn eight only crosses the watermark after finishing, so nothing was requested yet.
  await send(person, m.provider, 8)
  await person.drain()
  expect(m.notes).toEqual([])
  expect(person.balance().interactive).toBe(10_000_000 - 8)
  expect(count(db, 'block_v1')).toBe(0)
  await first.drain()
  db.close()
})

test('forgetting a source during preparation cancels it and erases the window', async () => {
  const { db, first } = await seeded()
  first.record(claim)
  let seen: AbortSignal | undefined
  const m = model((_, signal) => {
    seen = signal
    return (async function* () {
      await new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    })()
  })
  const person = openBeing(db, options)
  // The recorded claim closes the seeded windows once; reseed a conversation afterwards.
  await send(person, m.provider, 8)
  for (let i = 9; i <= 16 && !seen; i++) {
    await send(person, m.provider, i)
    await idle()
  }
  expect(seen).toBeDefined()
  const before = person.balance().interactive!
  person.forget('m', 1)
  await idle()
  expect(seen!.aborted).toBe(true)
  expect(count(db, 'window_v1')).toBe(0)
  expect(count(db, 'message_v1')).toBe(0)
  expect(count(db, 'block_v1')).toBe(0)
  expect(person.balance().interactive).toBe(before)
  expect(person.balance().pending).toBeNull()
  await person.drain()
  await first.drain()
  db.close()
})

const events =
  (...list: ModelEvent[]): Summary =>
  () =>
    (async function* () {
      yield* list
    })()

test.each([
  ['an error event', events({ type: 'error', code: 'http_500', retryable: true }), 2048, 0],
  [
    'a tool reply without text',
    events({
      type: 'completed',
      usage: 11,
      reply: { kind: 'tool', action: { name: 'x', args: {} } },
    }),
    11,
    0,
  ],
  [
    'blank text',
    events({ type: 'completed', usage: 11, reply: { kind: 'text', text: '   ' } }),
    11,
    0,
  ],
  [
    'a thrown error',
    (() => {
      throw Error('offline')
    }) as unknown as Summary,
    2048,
    0,
  ],
  [
    'an invalid usage count',
    events({ type: 'completed', usage: -1, reply: { kind: 'text', text: 'BAD USAGE' } }),
    2048,
    1,
  ],
  [
    'a progress event before text',
    events(
      { type: 'reasoning.delta', text: 'thinking' },
      { type: 'completed', usage: 11, reply: { kind: 'text', text: 'GOOD' } },
    ),
    11,
    1,
  ],
])('background summary handles %s', async (_, summary, charge, blocks) => {
  const { db, first } = await seeded()
  const m = model(summary)
  const person = openBeing(db, options)
  const before = person.balance().interactive!
  await send(person, m.provider, 8)
  await idle()
  expect(m.notes).toHaveLength(1)
  expect(person.balance().interactive).toBe(before - 1 - charge)
  expect(count(db, 'block_v1')).toBe(blocks)
  expect(person.balance().pending).toBeNull()
  await person.drain()
  await first.drain()
  db.close()
})

test('a summary is skipped when the remaining allowance cannot cover its budget', async () => {
  const db = new DatabaseSync(':memory:')
  const firstOptions = {
    ...options,
    backgroundCompaction: false,
    maxOutput: 200,
    steps: 1,
    allowance: { interactive: 1000 },
  }
  const first = openBeing(db, firstOptions)
  const m = model()
  for (let i = 1; i <= 6; i++) await send(first, m.provider, i)
  // Leave less than the summary budget but enough to try one more turn.
  db.prepare('UPDATE wallets SET interactive=?').run(300)
  const person = openBeing(db, { ...options, backgroundCompaction: true, maxOutput: 200, steps: 1 })
  const before = person.balance().interactive!
  await send(person, m.provider, 7)
  await idle()
  expect(m.notes).toEqual([])
  expect(count(db, 'block_v1')).toBe(0)
  expect(person.balance().interactive).toBe(before - 1)
  await person.drain()
  await first.drain()
  db.close()
})
