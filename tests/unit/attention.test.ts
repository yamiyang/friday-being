import { DatabaseSync } from 'node:sqlite'
import { test, expect } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script, read, directory } from '../script.js'
import { teamNotes } from '../team.js'
const scope = { tenant: 'org', owner: 'me', id: 'Friday' }
const turn = { event: 'first', session: 'chat', user: 'receipt', audience: 'owner' } as const
function fixture() {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, { scope, teamNotes, now: () => 1000, allowance: { interactive: 10000 } })
  function add(id: string, label: string, status: 'claim' | 'uncertain' | 'verified' = 'claim') {
    a.record({
      id,
      label,
      status,
      expected: 0,
      event: id,
      source: id,
      detail: 'private-' + id,
      proof: 'receipt',
    })
  }
  return { db, a, add }
}
test('after negative feedback a read locates different evidence for that topic without fetching another payload', async () => {
  const { db, a, add } = fixture()
  add('a', 'Receipt', 'verified')
  add('b', 'another question', 'verified')
  add('c', 'receipt', 'uncertain')
  add('d', 'receipt', 'uncertain')
  const m = script(read, 'answer', read, 'answer')
  await a.send(turn, m.provider)
  a.feedback('first', 0, 'bad')
  await a.send({ ...turn, event: 'next' }, m.provider)
  m.verify()
  expect(a.decision('next')!.strategy).toBe('verify')
  expect(m.inputs[0]!.system).toEqual(m.inputs[2]!.system)
  expect(m.inputs[0]!.context).toEqual(m.inputs[2]!.context)
  const current = directory(m.inputs[2]!).find((e) => e.label === 'Receipt')!
  const first = JSON.parse(m.inputs[1]!.history[0]!.result)
  const checked = JSON.parse(m.inputs[3]!.history[0]!.result)
  expect(first.detail).toBe('private-d')
  expect(first).not.toHaveProperty('otherRecords')
  expect(checked).toEqual({ ...first, otherRecords: [{ ref: current.ref, status: 'verified' }] })
  expect(a.profile().revision).toBe(4)
  expect(a.balance().interactive).toBe(10000 - 16)
  db.close()
})

test('private comparisons exclude team records and never alter a shared read', async () => {
  const { db, a, add } = fixture()
  a.grantTeam(true)
  add('x', teamNotes[0]!.label, 'uncertain')
  const m = script(
    'ok',
    read,
    (input) => ({
      kind: 'tool',
      action: {
        name: 'memory.read',
        args: { ref: directory(input).find((e) => e.status === 'verified')!.ref },
      },
    }),
    'ok',
  )
  await a.send(turn, m.provider)
  a.feedback('first', 0, 'bad')
  await a.send({ ...turn, event: 'next', user: teamNotes[0]!.label }, m.provider)
  m.verify()
  expect(a.decision('next')!.strategy).toBe('verify')
  for (const h of m.inputs[3]!.history)
    expect(JSON.parse(h.result)).not.toHaveProperty('otherRecords')
  db.close()
})

test('curiosity follows a second private hop without copying details or changing the system message', async () => {
  const { db, a, add } = fixture()
  add('far', 'violet nebula')
  add('middle', 'blue violet')
  add('near', 'blue sky')
  for (let i = 0; i < 14; i++) add('f' + i, 'topic' + i)
  a.sleep()
  const query = { ...turn, user: 'blue sky' }
  const m = script(
    'plain',
    read,
    'first',
    read,
    'second',
    read,
    'third',
    (input) => {
      const far = directory(input).find((e) => e.label === 'violet nebula')
      return { kind: 'tool', action: { name: 'memory.read', args: { ref: far?.ref ?? 'absent' } } }
    },
    'more',
  )
  await a.send(query, m.provider)
  for (const user of ['topic1', 'topic2', 'topic3'])
    await a.send({ ...turn, user, event: user }, m.provider)
  await a.send({ ...query, event: 'again' }, m.provider)
  m.verify()
  expect(a.decision('again')!.strategy).toBe('explore')
  expect(m.inputs[0]!.system).toBe(m.inputs[7]!.system)
  expect(m.inputs[0]!.context).not.toContain('violet nebula')
  expect(
    directory(m.inputs[7]!)
      .slice(0, 3)
      .map((n) => n.label),
  ).toEqual(['blue sky', 'blue violet', 'violet nebula'])
  expect(m.inputs[7]!.context).not.toContain('private-far')
  expect(m.inputs[8]!.history[0]!.result).toContain('private-far')
  db.close()
})

test('tired attention prunes only incidental entries, keeps shared knowledge and rejects a hidden reference', async () => {
  const { db, a, add } = fixture()
  a.grantTeam(true)
  for (let i = 0; i < 15; i++) add('n' + i, 'topic-' + i + '!')
  const full = a.directory(turn, '')
  const ref = full[7]!.ref
  const hiddenDetail = a.recall(turn, '', ref).detail
  const m = script(
    ...Array<string>(7).fill('ok'),
    () => ({ kind: 'tool', action: { name: 'memory.read', args: { ref } } }),
    'no evidence',
    'specific',
    'rested',
  )
  for (let i = 0; i < 7; i++) await a.send({ ...turn, event: String(i) }, m.provider)
  expect(a.psyche().fatigue).toBeGreaterThan(0.6)
  const rejected = await a.send(turn, m.provider)
  const matches = Array.from({ length: 9 }, (_, i) => 'topic-' + i + '!')
  await a.send({ ...turn, event: 'query', user: matches.join(' ') }, m.provider)
  expect(a.directory(turn, '')).toEqual(full)
  a.sleep()
  await a.send({ ...turn, event: 'after' }, m.provider)
  m.verify()
  expect(directory(m.inputs[0]!)).toHaveLength(12)
  expect(a.decision(turn.event)).toMatchObject({ version: 2, focused: true })
  expect(a.decision('after')).toMatchObject({ version: 2, focused: false })
  expect(directory(m.inputs[7]!)).toHaveLength(6)
  expect(directory(m.inputs[7]!).at(-1)!.label).toBe(teamNotes[0]!.label)
  expect(rejected).toEqual({ status: 'completed', output: 'no evidence', usage: 8 })
  expect(JSON.parse(m.inputs[8]!.history[0]!.result).error.code).toBe('UNAVAILABLE')
  expect(JSON.stringify(m.inputs[8]!)).not.toContain(hiddenDetail)
  const selected = directory(m.inputs[9]!).map((n) => n.label)
  expect(selected).toHaveLength(10)
  expect(selected).toEqual(expect.arrayContaining([...matches, teamNotes[0]!.label]))
  expect(directory(m.inputs[10]!)).toHaveLength(12)
  db.close()
})
