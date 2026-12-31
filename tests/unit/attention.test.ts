import { DatabaseSync } from 'node:sqlite'
import { test, expect } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script, read, directory } from '../script.js'
import { teamNotes } from '../team.js'
const scope = { tenant: 'org', owner: 'me', id: 'Friday' }
const turn = { event: 'first', session: 'chat', user: 'receipt', audience: 'owner' } as const
function fixture() {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, {
    scope,
    teamNotes,
    now: () => 1000,
    allowance: { interactive: 10000 },
    steps: 3,
  })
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

test('fatigue alone cannot change attention, recall, strategy or inference', async () => {
  const { db, a, add } = fixture()
  a.grantTeam(true)
  for (let i = 0; i < 15; i++) add('n' + i, 'topic-' + i + '!')
  const ref = a.directory(turn, '')[7]!.ref
  const m = script(
    ...Array<string>(7).fill('ok'),
    () => ({ kind: 'tool', action: { name: 'memory.read', args: { ref } } }),
    'ok',
  )
  for (let i = 0; i < 7; i++) await a.send({ ...turn, event: String(i) }, m.provider)
  const tired = a.psyche()
  expect(tired.fatigue).toBeGreaterThan(0.6)
  await a.send(turn, m.provider)
  expect(directory(m.inputs[7]!)).toEqual(directory(m.inputs[0]!))
  expect(m.inputs[8]!.history[0]!.result).toContain(a.recall(turn, '', ref).detail)
  const before = a.psyche()
  a.sleep()
  expect(a.psyche()).toMatchObject({
    fatigue: 0,
    affect: before.affect,
    alternatives: before.alternatives,
    reasoningEffort: before.reasoningEffort,
  })
  await a.drain()
  expect(db.prepare("SELECT count(*) AS n FROM life_v1 WHERE kind='dream'").get()!.n).toBe(0)
  m.verify()
  db.close()
})
