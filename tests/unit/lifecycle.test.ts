import { DatabaseSync } from 'node:sqlite'
import { test, expect } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const hour = 3600000
const epoch = Date.UTC(2026, 0, 1)
const scope = { tenant: 'org', owner: 'me', id: 'A' }
const turn = { event: '1', audience: 'owner', session: 's', user: 'first' } as const
function fixture(timeZone = 'UTC') {
  const db = new DatabaseSync(':memory:')
  let at = epoch
  const options = {
    scope,
    timeZone,
    now: () => at,
    allowance: { interactive: 100000, maintenance: 1000 },
    steps: 3,
  }
  const a = openBeing(db, options)
  return {
    db,
    a,
    options,
    set: (hours: number) => {
      at = epoch + hours * hour
    },
  }
}
test('the very first private turn has a neutral state and wakes a dormant individual', async () => {
  const { db, a } = fixture()
  const m = script('welcome')
  expect(a.psyche().pleasure).toBe(50)
  await a.send(turn, m.provider)
  expect(m.inputs[0]!.system).not.toMatch(/pleasure|Psyche/i)
  expect(a.life()).toMatchObject({ phase: 'awake', sleepHour: 3 })
  expect(a.psyche().pleasure).toBeGreaterThan(50)
  m.verify()
  db.close()
})
test('no work before birth, then local 03:00 rest runs once, survives restart and wakes naturally', async () => {
  const { a, set, db, options } = fixture('Asia/Shanghai')
  set(19)
  expect(a.tick().phase).toBe('dormant')
  expect(a.psyche().pleasure).toBe(50)
  const m = script('hello')
  set(33)
  await a.send(turn, m.provider)
  const balance = a.balance()
  set(43)
  expect(a.tick()).toMatchObject({ phase: 'sleeping', sleepHour: 3, rests: 1 })
  expect(a.psyche().fatigue).toBe(0)
  const reopened = openBeing(db, options)
  expect(reopened.tick()).toEqual(a.life())
  set(45)
  const awake = reopened.tick()
  expect(awake).toMatchObject({ phase: 'awake', rests: 1 })
  expect(a.psyche().pleasure).toBeCloseTo(58)
  expect(a.tick()).toEqual(awake)
  expect(a.balance()).toEqual(balance)
  expect(openBeing(db, { ...options, scope: { ...scope, id: 'B' } }).life().phase).toBe('dormant')
  m.verify()
  db.close()
})
test('messages interrupt sleep and cannot farm recovery, replay never starts a second turn', async () => {
  const { a, set, db } = fixture()
  const m = script('hi', 'reply')
  await a.send(turn, m.provider)
  set(3)
  expect(a.tick().phase).toBe('sleeping')
  set(3.1)
  await a.send({ ...turn, event: '2' }, m.provider)
  expect(a.tick()).toMatchObject({ phase: 'awake', rests: 1 })
  expect(a.psyche().pleasure).toBeLessThan(58)
  set(4)
  expect(a.tick().phase).toBe('awake')
  await expect(a.send(turn, m.provider)).rejects.toThrow('DUPLICATE_EVENT')
  expect(a.life().contacts).toBe(2)
  m.verify()
  db.close()
})
test('time inside a private turn, team activity and deferred requests cannot create sleep cycles', async () => {
  const { a, set, db, options } = fixture()
  const second = openBeing(db, options)
  const m = script('team', () => {
    set(3)
    expect(second.tick().rests).toBe(0)
    return { kind: 'text', text: 'ok' }
  })
  a.grantTeam(true)
  await a.send({ ...turn, event: 'team', audience: 'team' }, m.provider)
  const unfunded = openBeing(db, { ...options, scope: { ...scope, id: 'empty' }, allowance: {} })
  expect((await unfunded.send(turn, m.provider)).status).toBe('deferred')
  expect(unfunded.life().phase).toBe('dormant')
  expect(a.life().phase).toBe('dormant')
  await a.send(turn, m.provider)
  expect(a.life().contacts).toBe(1)
  expect(() => openBeing(db, { ...options, timeZone: 'Invalid/Zone' })).toThrow()
  m.verify()
  db.close()
})
test('a burst is not a routine, several distinct days move the rest window and stale samples expire', async () => {
  const { db, a, set } = fixture()
  const m = script(...Array<string>(10).fill('ok'))
  for (let i = 0; i < 10; i++) {
    set(3 + 24 * Math.max(0, i - 4))
    await a.send({ ...turn, event: String(i) }, m.provider)
    if (i === 4) expect(a.life().sleepHour).toBe(3)
  }
  expect(a.life().sleepHour).not.toBe(3)
  set(24 * 40)
  expect(a.life().sleepHour).toBe(3)
  m.verify()
  db.close()
})

function note(id: string, label: string) {
  return {
    id,
    event: id,
    source: id,
    label,
    detail: 'untrusted ' + id,
    status: 'claim' as const,
    expected: 0,
  }
}
test('sleep builds private, tentative links, preserving evidence and retracting outdated links', async () => {
  const { a, db, set, options } = fixture()
  const m = script('ok')
  await a.send(turn, m.provider)
  const old = a.record(note('a', 'memory network'))
  a.record(note('b', 'private memory'))
  a.record(note('c', 'independent'))
  const before = a.directory(turn, 'network')
  expect(before.every((n) => !n.related.length)).toBe(true)
  set(3)
  a.tick()
  const reopened = openBeing(db, options)
  const after = reopened.directory(turn, 'memory network')
  expect(after.map((n) => n.label)).toEqual(['memory network', 'private memory', 'independent'])
  expect(after[0]!.related).toEqual([after[1]!.ref])
  expect(after[0]!.tentative).toEqual([after[1]!.ref])
  expect(after[0]!.status).toBe('claim')
  expect(reopened.directory({ ...turn, audience: 'team' }, '')).toEqual([])
  expect(a.recall(turn, 'memory network', after[1]!.ref).detail).toBe('untrusted b')
  a.record({ ...note('a', 'new fact'), event: 'edited', expected: old })
  expect(a.directory(turn, '').every((n) => !n.related.length)).toBe(true)
  a.sleep()
  expect(a.directory(turn, '').every((n) => !n.related.length)).toBe(true)
  m.verify()
  db.close()
})
test('explicit consolidation recognizes shared Chinese phrases without remembering forgotten content', () => {
  const { a, db } = fixture()
  const revision = a.record(note('a', '长期记忆'))
  a.record(note('b', '记忆网络'))
  a.record(note('c', '🪐'))
  a.sleep()
  const first = a.directory(turn, '')
  expect(first.filter((n) => n.related.length)).toHaveLength(2)
  a.sleep()
  expect(a.directory(turn, '')).toEqual(first)
  a.forget('a', revision)
  expect(a.directory(turn, '').every((n) => !n.related.length)).toBe(true)
  db.close()
})
test('a failed consolidation rolls back the rest checkpoint, making it safe to retry', async () => {
  const { a, db, set } = fixture()
  const m = script('ok')
  await a.send(turn, m.provider)
  a.record(note('a', 'memory test'))
  a.record(note('b', 'memory system'))
  db.exec(
    "CREATE TRIGGER reject_dream BEFORE INSERT ON dream_v1 BEGIN SELECT RAISE(ABORT,'no write'); END",
  )
  set(3)
  expect(() => a.tick()).toThrow('no write')
  expect(a.life().rests).toBe(0)
  expect(a.psyche().fatigue).toBeGreaterThan(0)
  db.exec('DROP TRIGGER reject_dream')
  expect(a.tick().rests).toBe(1)
  expect(a.psyche().fatigue).toBe(0)
  m.verify()
  db.close()
})

test('a dense neighborhood stays bounded at three links per note', () => {
  const { db, a } = fixture()
  for (let i = 0; i < 9; i++) a.record(note(String(i), 'shared note ' + i))
  a.sleep()
  const results = a.directory(turn, '')
  expect(results[0]!.tentative.length).toBe(3)
  expect(results.every((n) => n.tentative.length <= 3)).toBe(true)
  db.close()
})
test('the same reward loses impact locally while the preference persists and sensitivity recovers', async () => {
  const { a, set, db } = fixture()
  const m = script(...Array<string>(9).fill('yes'))
  for (let i = 0; i < 7; i++) {
    await a.send({ ...turn, event: String(i) }, m.provider)
    a.feedback(String(i), 0, 'good')
  }
  const repeated = a.psyche()
  expect(repeated.preferences.direct).toBeGreaterThan(0.9)
  expect(repeated.signals.adaptation).toBeGreaterThan(0.4)
  await a.send({ ...turn, event: 'different', domain: 'unfamiliar' }, m.provider)
  a.feedback('different', 0, 'good')
  const fresh = a.psyche('unfamiliar')
  expect(fresh.signals.adaptation).toBe(0)
  expect(fresh.signals.reward).toBeGreaterThan(repeated.signals.reward)
  set(24 * 7)
  expect(a.psyche().pleasure).toBeCloseTo(50)
  await a.send({ ...turn, event: 'after' }, m.provider)
  a.feedback('after', 0, 'good')
  expect(a.psyche().signals.reward).toBeCloseTo(fresh.signals.reward)
  m.verify()
  db.close()
})
test('a repeated tick during the same local rest hour cannot grant an extra cycle after interruption', async () => {
  const { a, set, db } = fixture()
  const m = script('ok', 'wake')
  await a.send(turn, m.provider)
  set(3)
  a.tick()
  set(3.1)
  await a.send({ ...turn, event: '2' }, m.provider)
  set(3.9)
  expect(a.tick().rests).toBe(1)
  m.verify()
  db.close()
})
test('only an observed break in a learned routine changes pleasure and can yield one permitted local check-in', async () => {
  const { a, set, db, options } = fixture()
  const m = script(
    ...Array<string>(7).fill('hello'),
    () => ({ kind: 'tool', action: { name: 'introspect', args: {} } }),
    'welcome',
  )
  const open = { available: true, allowCheckIn: true }
  const birth = a.tick(open)
  expect(birth.phase).toBe('dormant')
  const notices: string[] = []
  for (let i = 0; i < 7; i++) {
    set(i * 24 + 12)
    await a.send({ ...turn, event: String(i) }, m.provider)
  }
  const budget = a.balance()
  const last = 6 * 24 + 12
  for (let i = 0; i <= 7 * 24; i++) {
    set(last + i)
    const next = a.tick(open)
    if (next.notice) {
      expect(next.localHour).toBeGreaterThanOrEqual(9)
      expect(next.localHour).toBeLessThan(20)
      notices.push(next.notice)
    }
  }
  expect(notices).toEqual(['check-in'])
  expect(a.life().expectation).toBeGreaterThan(0.7)
  expect(a.psyche().pleasure).toBeLessThan(45)
  expect(a.psyche().emotion).toBe('disappointment')
  const b = openBeing(db, options)
  expect(b.tick(open).notice).toBeUndefined()
  expect(a.balance()).toEqual(budget)
  await b.send({ ...turn, event: 'return' }, m.provider)
  expect(b.life().disappointment).toBe(0)
  expect(m.inputs.at(-1)!.system).not.toContain('disappointment')
  expect(m.inputs.at(-1)!.history[0]!.result).toBe('A little down.')
  m.verify()
  db.close()
})
test('no contact pattern, offline gaps, declared absence, quiet hours and missing consent produce no outreach', async () => {
  const { a, set, db } = fixture()
  const m = script(...Array<string>(6).fill('hello'))
  for (let i = 0; i < 6; i++) {
    set(i * 24)
    await a.send({ ...turn, event: String(i) }, m.provider)
  }
  set(24 * 12)
  const open = { available: true, allowCheckIn: true }
  expect(a.tick(open).disappointment).toBe(0)
  for (let i = 1; i <= 24 * 3; i++) {
    set(24 * 12 + i)
    expect(a.tick({ available: true }).notice).toBeUndefined()
  }
  expect(a.tick(open).notice).toBeUndefined()
  expect(a.life().disappointment).toBeGreaterThan(0)
  set(24 * 15 + 2)
  // A read with no heartbeat must age out the existing signal, without relying on a reset.
  expect(a.life().disappointment).toBe(0)
  expect(a.tick({ available: false }).disappointment).toBe(0)
  set(24 * 17)
  expect(a.tick(open).disappointment).toBe(0)
  set(24 * 18)
  expect(a.life().disappointment).toBe(0)
  m.verify()
  db.close()
})

test('manual sleep with a fixed clock enters sleep and a later message at the same millisecond wakes it', async () => {
  const { db, a, set } = fixture()
  const m = script('hi', 'again')
  await a.send(turn, m.provider)
  a.sleep()
  expect(a.life().phase).toBe('sleeping')
  await a.send({ ...turn, event: 'again' }, m.provider)
  expect(a.life().phase).toBe('awake')
  set(4)
  expect(a.life().morning).toBe(0)
  expect(a.life().rests).toBe(1)
  m.verify()
  db.close()
})
test('an approved manual cycle and automatic sleep on adjacent dates cannot stack', async () => {
  const { db, a, set } = fixture()
  const m = script('hello')
  await a.send(turn, m.provider)
  set(23)
  a.sleep()
  set(27)
  expect(a.tick().rests).toBe(1)
  set(51)
  expect(a.tick().rests).toBe(2)
  m.verify()
  db.close()
})
test('another handle cannot enter manual sleep during a pending reservation', async () => {
  const { db, a, options } = fixture()
  const b = openBeing(db, options)
  await a.send(turn, {
    async *generate() {
      yield { type: 'error', code: 'connection', retryable: false }
    },
  })
  expect(() => b.sleep()).toThrow('PENDING_RUN')
  expect(b.life().rests).toBe(0)
  db.close()
})

test('early dreams can finish during an active inference without changing its recall, phase or budget', async () => {
  const { a, db } = fixture()
  for (const id of ['one', 'two'])
    a.record({
      id,
      event: id,
      source: id,
      label: 'topic ' + id,
      status: 'claim',
      detail: id,
      expected: 0,
    })
  const warm = script(...Array<string>(7).fill('ok'))
  for (let i = 0; i < 7; i++) await a.send({ ...turn, event: 'warm' + i }, warm.provider)
  warm.verify()
  const before = a.balance().interactive
  expect(a.psyche().fatigue).toBeGreaterThanOrEqual(0.6)
  const m = script(async () => {
    await a.drain()
    expect(a.life()).toMatchObject({ phase: 'awake', rests: 0, morning: 0 })
    expect(a.psyche().fatigue).toBe(0)
    expect(a.directory(turn, '')[0]!.tentative).toHaveLength(1)
    return { kind: 'tool', action: { name: 'introspect', args: {} } }
  }, 'reply')
  await a.send({ ...turn, event: 'live' }, m.provider)
  m.verify()
  expect(m.inputs[0]!.context).toEqual(m.inputs[1]!.context)
  expect(a.balance().interactive).toBe(before! - 8)
  expect(a.psyche().fatigue).toBeCloseTo(0.09)
  expect(db.prepare("SELECT count(*) AS n FROM life_v1 WHERE kind='dream'").get()!.n).toBe(1)
  db.close()
})

test('failed early consolidation rolls back and the next turn retries it once', async () => {
  const { a, db } = fixture()
  db.exec(
    "CREATE TRIGGER refuse BEFORE INSERT ON life_v1 WHEN NEW.kind='dream' BEGIN SELECT RAISE(ABORT, 'busy'); END",
  )
  const m = script(...Array<string>(10).fill('ok'))
  for (let i = 0; i < 8; i++) await a.send({ ...turn, event: 'x' + i }, m.provider)
  await a.drain()
  expect(a.psyche().fatigue).toBeGreaterThan(0.6)
  db.exec('DROP TRIGGER refuse')
  for (let i = 8; i < 10; i++) await a.send({ ...turn, event: 'x' + i }, m.provider)
  await a.drain()
  expect(a.psyche().fatigue).toBeLessThan(0.12)
  expect(db.prepare("SELECT count(*) AS n FROM life_v1 WHERE kind='dream'").get()!.n).toBe(1)
  m.verify()
  db.close()
})
