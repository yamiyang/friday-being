import { expect, test, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  combineBodyGrants,
  type Body,
  type BodyPermission,
  type ChatInput,
  type ModelProvider,
  type Reply,
} from '@kinyo/harness'
import { createBodyAuthority, openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'
import { transcripts } from '../../packages/being/src/transcript.js'
import { initialize } from '../../packages/being/src/store.js'

const scope = { tenant: 'org', owner: 'self', id: 'alice' }
const options = { scope, now: () => 1, allowance: { interactive: 10_000_000 }, maxOutput: 2048 }
const turn = { session: 's', audience: 'owner', user: 'hello' } as const
const claim = {
  event: 'e1',
  id: 'm',
  source: 'src',
  label: 'plan',
  detail: 'private detail',
  expected: 0,
  status: 'claim',
} as const
const rows = (db: DatabaseSync, table: string) =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n)

function talker(reply: (input: ChatInput, step: number) => Reply, note = '摘要：待办 B。') {
  const inputs: ChatInput[] = []
  const notes: ChatInput[] = []
  const provider: ModelProvider = {
    async *generate(input) {
      if (input.purpose) {
        notes.push(input)
        yield { type: 'completed', usage: 11, reply: { kind: 'text', text: note } }
        return
      }
      inputs.push(input)
      yield { type: 'completed', usage: 1, reply: reply(input, inputs.length) }
    },
  }
  return { provider, inputs, notes }
}

test('each conversation continues after a restart, separately from the others', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'being-'))
  try {
    const path = join(dir, 'memory.sqlite')
    const m = script('a1', 'b1', 'a2', 'team')
    let db = new DatabaseSync(path)
    let person = openBeing(db, options)
    person.grantTeam(true)
    await person.send({ ...turn, event: '1' }, m.provider)
    await person.send({ ...turn, event: '2', session: 'other' }, m.provider)
    db.close()
    db = new DatabaseSync(path)
    person = openBeing(db, options)
    await person.send({ ...turn, event: '3' }, m.provider)
    expect(m.inputs[2]!.previous).toEqual([{ user: 'hello', assistant: 'a1' }])
    await person.send({ ...turn, event: '4', audience: 'team' }, m.provider)
    expect(m.inputs[3]!.previous).toEqual([])
    m.verify()
    db.close()
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('reports the latest fitted history usage for the owner and expires it with the window', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  const model = script('first', 'second', 'team')
  expect(person.contextUsage('s')).toBeUndefined()
  await person.send({ ...turn, event: 'first' }, model.provider)
  const first = person.contextUsage('s')!
  expect(first.used).toBeLessThanOrEqual(first.limit)
  expect(first.limit).toBeGreaterThan(0)
  await person.send({ ...turn, event: 'second' }, model.provider)
  const next = openBeing(db, options).contextUsage('s')!
  expect(next.used).toBeGreaterThan(first.used)
  person.grantTeam(true)
  await person.send({ ...turn, audience: 'team', event: 'team' }, model.provider)
  expect(person.contextUsage('s')).toBeUndefined()
  expect(person.contextUsage('other')).toBeUndefined()
  person.endSession('s')
  expect(rows(db, 'history_usage_v1')).toBe(0)
  model.verify()
  db.close()
})

test('a new fact keeps every conversation, while a retraction erases them all at once', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  const m = script(...Array.from({ length: 6 }, (_, i) => 'answer ' + i))
  let event = 0
  const say = (session: string) =>
    person.send({ ...turn, session, event: String(++event) }, m.provider)
  await say('a')
  await say('b')
  person.record(claim)
  await say('a')
  expect(m.inputs[2]!.previous).toHaveLength(1)
  const correction = { ...claim, event: 'e2', expected: 1, detail: 'corrected' }
  person.record(correction)
  expect(rows(db, 'window_v1') + rows(db, 'message_v1')).toBe(0)
  await say('a')
  expect(m.inputs[3]!.previous).toEqual([])
  person.forget('m', 2)
  expect(rows(db, 'message_v1')).toBe(0)
  await say('a')
  person.grantTeam(false)
  expect(rows(db, 'message_v1')).toBe(2)
  person.grantTeam(true)
  expect(rows(db, 'message_v1')).toBe(0)
  await say('a')
  person.endSession('unrelated')
  expect(rows(db, 'message_v1')).toBe(2)
  person.endSession('a')
  expect(rows(db, 'message_v1')).toBe(0)
  m.verify()
  db.close()
})

test('a long conversation is condensed, charged, stored and readable after a restart', async () => {
  const db = new DatabaseSync(':memory:')
  const config = { ...options, context: 12000, backgroundCompaction: false }
  const m = talker((_, step) =>
    step === 81
      ? { kind: 'tool', action: { name: 'context.recall', args: { ref: 'msg#1-2' } } }
      : { kind: 'text', text: 'answer ' + step + 'a'.repeat(400) },
  )
  let usage = 0
  for (let i = 1; i <= 80; i++) {
    const result = await openBeing(db, config).send(
      { ...turn, event: String(i), user: `question ${i} ` + 'q'.repeat(400) },
      m.provider,
    )
    expect(result.status).toBe('completed')
    if ('usage' in result) usage += result.usage
  }
  expect(usage).toBe(80 + 11 * m.notes.length)
  expect(openBeing(db, config).balance().interactive).toBe(10_000_000 - usage)
  const blocks = db.prepare('SELECT level,retired FROM block_v1 ORDER BY id').all()
  expect(blocks.some((b) => Number(b.level) > 1)).toBe(true)
  expect(blocks.some((b) => b.retired === 1)).toBe(true)
  expect(rows(db, 'message_v1')).toBe(160)
  const last = m.inputs.at(-1)!
  expect(last.context).toContain('摘要：待办 B。')
  expect(last.previous!.at(-1)!.user).toContain('question 79 ')
  await openBeing(db, config).send({ ...turn, event: 'recall', user: 'what?' }, m.provider)
  expect(m.inputs.at(-1)!.history[0]!.result).toContain('msg#1 user\nquestion 1 q')
  const block = db.prepare('SELECT id FROM block_v1 WHERE retired=1').get()!
  const ask = talker((input) =>
    input.history.length < 2
      ? {
          kind: 'tool',
          action: {
            name: 'context.recall',
            args: { ref: input.history.length ? 'B#999' : 'B#' + block.id },
          },
        }
      : { kind: 'text', text: 'ok' },
  )
  await openBeing(db, config).send({ ...turn, event: 'block', user: 'and?' }, ask.provider)
  const [found, missing] = ask.inputs.at(-1)!.history
  expect(found!.result).toContain('摘要：待办 B。')
  expect(missing!.result).toContain('NOT_FOUND')
  db.close()
})

test('forgetting a source while a summary is being written discards the summary and the turn', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, { ...options, context: 12000, backgroundCompaction: false })
  person.record(claim)
  let armed = false
  const m = talker(() => ({ kind: 'text', text: 'z'.repeat(900) }))
  const provider: ModelProvider = {
    async *generate(input, request) {
      if (input.purpose) {
        armed = true
        person.forget('m', 1)
      }
      yield* m.provider.generate(input, request)
    },
  }
  let result
  for (let i = 0; !armed; i++)
    result = await person.send({ ...turn, event: 'n' + i, user: 'y'.repeat(900) }, provider)
  expect(result).toMatchObject({ status: 'invalidated' })
  expect(rows(db, 'window_v1') + rows(db, 'message_v1') + rows(db, 'block_v1')).toBe(0)
  expect(person.balance().pending).toBeNull()
  db.close()
})

test('a loan keeps its conversation when permissions change and isolates a different Body or set', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  const body = (id: string): Body => ({
    id,
    capabilities: async () => ['fs.read', 'fs.write'],
    async *execute() {},
    inspect: vi.fn(),
    cancel: vi.fn(),
  })
  const owner = { tenant: 'org', workspace: 'w', principal: 'host', session: 'owner' }
  const lend = (id: string, extra: Partial<BodyPermission> = {}) =>
    createBodyAuthority(body(id), owner, () => 1).issue({
      relationship: 'shared',
      principal: person.principal,
      session: 's',
      capabilities: ['fs.read'],
      ...extra,
    } as BodyPermission)
  const uuid = () => 'local@1:' + crypto.randomUUID()
  const set = (...names: string[]) =>
    combineBodyGrants(
      names.map((name) => ({ name, description: name, grant: lend(name + '@1:' + uuid()) })),
    )
  const m = talker(() => ({ kind: 'text', text: 'ok' }))
  let event = 0
  // Whether the previous turn is still visible under each successive loan.
  const seen = async (grant?: ReturnType<typeof lend> | ReturnType<typeof set>) => {
    const result = await person.send(
      { ...turn, event: 'l' + ++event },
      m.provider,
      undefined,
      grant && { grant },
    )
    expect(result.status).toBe('completed')
    return m.inputs.at(-1)!.previous!.length > 0
  }
  expect(await seen(lend(uuid()))).toBe(false)
  expect(await seen(lend(uuid()))).toBe(true)
  expect(await seen(lend('studio'))).toBe(false)
  expect(await seen(lend('studio', { approval: 'always' }))).toBe(true)
  expect(await seen(lend('studio', { expiresAt: 99 }))).toBe(true)
  expect(await seen(lend('studio', { relationship: 'borrowed', expiresAt: 99 }))).toBe(true)
  expect(await seen(lend('studio', { capabilities: ['fs.read', 'fs.write'] }))).toBe(true)
  expect(await seen(lend('studio', { directory: 'other' }))).toBe(true)
  expect(await seen()).toBe(false)
  expect(await seen(set('a', 'b'))).toBe(false)
  expect(await seen(set('a', 'b'))).toBe(true)
  expect(await seen(set('a'))).toBe(false)
  db.close()
})

test('an unusable context size is rejected before the store is touched', () => {
  const db = new DatabaseSync(':memory:')
  for (const context of [0, NaN, 1.5])
    expect(() => openBeing(db, { ...options, context })).toThrow('INVALID_BUDGET')
  expect(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get()!.n).toBe(0)
  db.close()
})

test('overlapping summary blocks from older writers are healed when a window opens', () => {
  const db = new DatabaseSync(':memory:')
  const store = initialize(db, scope)
  const windows = transcripts(db, store.key)
  const window = windows.open('s', 'owner', 'view')
  const insert = db.prepare('INSERT INTO block_v1 VALUES(?,?,?,?,?,?,?,?,0)')
  insert.run(window, 1, 2, 1, 10, '[]', '[]', 'first')
  insert.run(window, 2, 1, 1, 8, '[]', '[]', 'contained')
  insert.run(window, 3, 1, 5, 15, '[]', '[]', 'extends')
  insert.run(window, 4, 1, 16, 20, '[]', '[]', 'normal')
  windows.open('s', 'owner', 'view')
  expect(
    db
      .prepare('SELECT id FROM block_v1 WHERE window=? AND retired=0 ORDER BY id')
      .all(window)
      .map((row) => Number(row.id)),
  ).toEqual([3, 4])
  db.close()
})

test('a transcript rejects summary commits with retired sources or overlapping live blocks', () => {
  const db = new DatabaseSync(':memory:')
  const store = initialize(db, scope)
  const windows = transcripts(db, store.key)
  const window = windows.open('s', 'owner', 'view')
  const archive = windows.archive(window)
  for (let i = 0; i < 6; i++) archive.append({ role: 'user', content: 'm' + i })
  const first = archive.commit({ level: 1, from: 1, to: 2, sources: [], tools: [], content: 'a' })
  const second = archive.commit({ level: 1, from: 3, to: 4, sources: [], tools: [], content: 'b' })
  const third = archive.commit({ level: 1, from: 5, to: 6, sources: [], tools: [], content: 'c' })
  expect(archive.shared).toBe(archive)
  expect({ ...archive }.shared).toBe(archive)
  const commit = (level: number, from: number, to: number, sources: number[]): number =>
    archive.commit({ level, from, to, sources, tools: [], content: 'x' })
  expect(() => commit(2, 1, 2, [first, 999])).toThrow('STALE_COMPACTION')
  expect(() => commit(1, 1, 2, [])).toThrow('STALE_COMPACTION')
  expect(() => commit(1, 2, 4, [])).toThrow('STALE_COMPACTION')
  expect(() => commit(2, 1, 4, [first, third])).toThrow('STALE_COMPACTION')
  const merged = commit(2, 1, 4, [first, second])
  expect(merged).toBeGreaterThan(third)
  expect(() => commit(2, 1, 4, [first, second])).toThrow('STALE_COMPACTION')
  windows.close('s')
  expect(() => commit(2, 1, 2, [merged])).toThrow('STALE_WINDOW')
  db.close()
})

test('attachments reach the model and stay in the archive until the session ends', async () => {
  const db = new DatabaseSync(':memory:')
  const person = openBeing(db, options)
  const image = { mime: 'image/png' as const, data: 'aGVsbG8=' }
  const m = talker((_, step) => ({ kind: 'text', text: 'seen ' + step }))
  await person.send({ ...turn, event: 'img', attachments: [image] }, m.provider)
  expect(m.inputs[0]!.images).toEqual([image])
  expect(rows(db, 'message_images_v1')).toBe(1)
  await person.send({ ...turn, event: 'next' }, m.provider)
  expect(m.inputs[1]!.previous).toEqual([
    { user: 'hello', assistant: 'seen 1', images: [image] },
  ])
  await expect(
    person.send(
      { ...turn, event: 'bad', attachments: [{ mime: 'image/png', data: '!' }] as never },
      m.provider,
    ),
  ).rejects.toThrow('INVALID_ATTACHMENT')
  person.endSession('s')
  expect(rows(db, 'message_images_v1')).toBe(0)
  db.close()
})
