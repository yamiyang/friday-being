import { teamNotes } from '../team.js'
import { test, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { openBeing } from '../../packages/being/src/index.js'
import { directory, read, script } from '../script.js'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'being-test-'))
  const dbs: DatabaseSync[] = []
  function connect() {
    const db = new DatabaseSync(join(dir, 'memory.sqlite'))
    dbs.push(db)
    return db
  }
  return {
    connect,
    close() {
      for (const db of dbs) if (db.isOpen) db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
const config = (id: string, tenant = 'demo') => ({
  teamNotes,
  scope: { tenant, owner: 'local', id },
  identity: { name: id, gender: '', persona: '' },
  now: () => 100,
  allowance: { interactive: 1000 },
  steps: 3,
})
const view = { audience: 'owner', session: 'one' } as const
const incident = {
  id: 'm',
  event: 'start',
  source: 'dispatch',
  expected: 0,
  status: 'uncertain',
  label: 'upload',
  detail: 'private operation data',
} as const

test('private evidence, correction, restart, selective recall, revocation and forgetting', async () => {
  const f = fixture()
  try {
    const db = f.connect()
    const alice = openBeing(db, config('Alice'))
    alice.grantTeam(true)
    alice.record(incident)
    alice.associate('m', 'verify', 1)
    const m = script('uncertain', read, 'resolved')
    const turn = { ...view, event: 'q1', user: 'upload' }
    await alice.send(turn, m.provider)
    const original = directory(m.inputs[0]!)[0]!
    expect(original.status).toBe('uncertain')
    const confirmed = {
      ...incident,
      expected: 1,
      event: 'result',
      status: 'verified' as const,
      proof: 'verified-42',
      detail: 'remote receipt',
    }
    expect(alice.record(confirmed)).toBe(3)
    expect(alice.record(confirmed)).toBe(3)
    expect(() => alice.recall(view, 'upload', original.ref)).toThrow('UNAVAILABLE')
    db.close()
    const next = f.connect()
    const resumed = openBeing(next, config('Alice'))
    await resumed.send({ ...turn, event: 'q2', session: 'two' }, m.provider)
    m.verify()
    const after = m.inputs[1]!
    expect(after.previous).toEqual([])
    expect(directory(after)[0]!.status).toBe('verified')
    expect(JSON.stringify(after)).not.toContain('verified-42')
    expect(m.inputs[2]!.history[0]?.result).toContain('verified-42')
    const old = directory(after)[0]!.ref
    resumed.grantTeam(false)
    resumed.forget('m', 3)
    next.close()
    const clean = openBeing(f.connect(), config('Alice'))
    expect(clean.directory(view, 'upload')).toEqual([])
    expect(() => clean.recall({ ...view, session: 'two' }, 'upload', old)).toThrow('UNAVAILABLE')
    expect(() => clean.record(confirmed)).toThrow('FORGOTTEN')
    const idle = script()
    expect(await clean.maintain('idle', idle.provider)).toMatchObject({ status: 'deferred' })
    idle.verify()
  } finally {
    f.close()
  }
})
test('one hundred private associations are invisible to Bob and to team views, including opaque references', () => {
  const f = fixture()
  try {
    const db = f.connect()
    const a = openBeing(db, config('Alice'))
    const b = openBeing(db, config('Bob'))
    const foreign = openBeing(db, config('Alice', 'other'))
    const team = { ...view, audience: 'team' as const }
    a.grantTeam(true)
    b.grantTeam(true)
    const before = b.directory(view, 'Verify before retry')
    const shared = a.directory(team, '')
    for (let i = 0; i < 100; i++) {
      const id = String(i)
      const revision = a.record({ ...incident, event: id, id, source: id })
      a.associate(id, 'verify', revision)
    }
    expect(b.directory(view, 'Verify before retry')).toEqual(before)
    expect(a.directory(team, '')).toEqual(shared)
    expect(foreign.directory(view, '')).toEqual([])
    const ref = a.directory(view, 'upload')[0]!.ref
    for (const person of [b, foreign])
      expect(() => person.recall(view, 'upload', ref)).toThrow('UNAVAILABLE')
    expect(b.recall(view, '', before[0]!.ref).source).toBe('team-policy')
    b.grantTeam(false)
    expect(() => b.recall(view, '', before[0]!.ref)).toThrow('UNAVAILABLE')
  } finally {
    f.close()
  }
})
test('two connections cannot spend the last block twice and unresolved usage survives a restart', async () => {
  const f = fixture()
  try {
    const options = { ...config('Bob'), allowance: { interactive: 192 } }
    const db = f.connect()
    const second = f.connect()
    const a = openBeing(db, options)
    const b = openBeing(second, options)
    const idle = script()
    const turn = { ...view, event: 'q1', user: 'hi' }
    const run = a.send(turn, {
      async *generate() {
        expect(b.balance().interactive).toBe(0)
        yield { type: 'error', code: 'lost', retryable: false }
      },
    })
    await expect(b.send({ ...turn, event: 'q2' }, idle.provider)).rejects.toThrow('PENDING_RUN')
    expect(await run).toEqual({ status: 'unsettled', event: 'q1' })
    db.close()
    second.close()
    const c = openBeing(f.connect(), options)
    expect(c.balance()).toMatchObject({ pending: 'q1', interactive: 0 })
    c.reconcile('q1', 15)
    expect(await c.send({ ...turn, event: 'q2' }, idle.provider)).toMatchObject({
      status: 'deferred',
    })
    await expect(c.send(turn, idle.provider)).rejects.toThrow('DUPLICATE_EVENT')
    idle.verify()
  } finally {
    f.close()
  }
})

test('different histories change the next identical decision after a cold restart, a correction restores parity', async () => {
  const f = fixture()
  try {
    const db = f.connect()
    const first = script('answer', 'answer')
    const turn = { ...view, event: 'first', user: 'same question' }
    for (const id of ['a', 'b']) {
      const person = openBeing(db, config(id))
      person.record(incident)
      person.record({
        ...incident,
        id: 'other',
        source: 'other',
        event: 'new',
        label: 'other',
        status: 'claim',
      })
      await person.send(turn, first.provider)
      person.feedback('first', 0, id === 'a' ? 'bad' : 'good')
      person.sleep()
    }
    first.verify()
    db.close()
    const reopened = f.connect()
    const later = (id: string) => openBeing(reopened, { ...config(id), now: () => 86400000 })
    const a = later('a'),
      b = later('b')
    expect(a.psyche().emotion).toBe('calm')
    expect(a.psyche().strategy).toBe('verify')
    expect(b.psyche().strategy).toBe('direct')
    const controls = { learning: false, affect: false }
    expect(a.psyche('general', controls).alternatives).toEqual(
      b.psyche('general', controls).alternatives,
    )
    expect(a.psyche('general', { learning: false }).strategy).toBe('direct')
    const next = script('reply', 'reply')
    for (const person of [a, b]) await person.send({ ...turn, event: 'next' }, next.provider)
    next.verify()
    expect(directory(next.inputs[0]!)[0]!.label).toBe('upload')
    expect(directory(next.inputs[1]!)[0]!.label).toBe('other')
    expect(a.balance()).toEqual(b.balance())
    a.feedback('first', 1, 'good')
    expect(a.psyche().strategy).toBe(b.psyche().strategy)
    expect(a.psyche().preferences).toEqual(b.psyche().preferences)
  } finally {
    f.close()
  }
})

test('two handles compete for the last Critic reservation without borrowing actor or maintenance tokens', async () => {
  const fixtureDb = fixture()
  try {
    let release!: () => void
    const waiting = new Promise<void>((r) => {
      release = r
    })
    const critic = script(async () => {
      await waiting
      return {
        kind: 'text',
        text: JSON.stringify({
          attribution: 'strategy',
          progress: 1,
          social: 1,
          knowledge: 0,
          surprise: 0,
          confidence: 1,
        }),
      }
    })
    const opts = { ...config('owner'), critic: { provider: critic.provider, dailyTokens: 1600 } }
    const a = openBeing(fixtureDb.connect(), opts)
    const b = openBeing(fixtureDb.connect(), opts)
    const actor = script('one', 'two', 'three', 'four')
    for (const [i, person] of [a, b].entries()) {
      await person.send({ ...view, user: 'first', event: 'a' + i }, actor.provider)
      await person.send({ ...view, user: '谢谢，解决了', event: 'b' + i }, actor.provider)
    }
    expect(a.criticStatus().attempts).toBe(1)
    expect(a.balance()).toEqual({ interactive: 984, maintenance: 0, pending: null })
    release()
    await Promise.all([a.drain(), b.drain()])
    actor.verify()
    critic.verify()
    const reopened = openBeing(fixtureDb.connect(), opts)
    expect(reopened.psyche().preferences.direct).toBe(0.2)
    expect(reopened.criticStatus()).toMatchObject({ attempts: 1, accepted: 1 })
  } finally {
    fixtureDb.close()
  }
})

test('a cold replay keeps the local calendar day unique across a repeated hour and a revoked dream', async () => {
  const f = fixture()
  try {
    let at = Date.parse('2026-10-25T00:00:00Z')
    const options = { ...config('Ada'), now: () => at, timeZone: 'Europe/Berlin' }
    const writer = f.connect()
    const a = openBeing(writer, options)
    const actor = script('ok')
    await a.send({ ...view, event: 'wake', user: 'wake up' }, actor.provider)
    const revision = a.record({ ...incident, label: 'database records' })
    a.record({ ...incident, event: 'two', id: 'two', source: 'separate', label: 'database schema' })
    expect(a.life().localHour).toBe(2)
    a.sleep()
    const spent = a.balance()
    writer.close()
    at += 3600000
    const b = openBeing(f.connect(), options)
    expect(b.life()).toMatchObject({ phase: 'sleeping', rests: 1, localHour: 2 })
    expect(b.directory(view, 'database')[0]!.tentative).toHaveLength(1)
    b.forget('m', revision)
    at += 3600000
    expect(b.tick()).toMatchObject({ phase: 'awake', rests: 1, morning: 8 })
    const c = openBeing(f.connect(), options)
    expect(c.tick()).toEqual(b.life())
    expect(c.directory(view, 'database')[0]!.tentative).toEqual([])
    expect(c.balance()).toEqual(spent)
    expect(c.criticStatus().attempts).toBe(0)
    actor.verify()
  } finally {
    f.close()
  }
})

test('an upgrade preserves an old plan, creates a scoped new decision and never replays raw state into the actor', async () => {
  const f = fixture()
  try {
    const db = f.connect()
    const a = openBeing(db, config('Self'))
    const first = script('one')
    const t = { ...view, event: 'old', user: 'hello' }
    await a.send(t, first.provider)
    first.verify()
    const old = {
      version: 1,
      expected: 0,
      strategy: 'direct',
      alternatives: a.decision('old')!.alternatives,
    }
    db.prepare('UPDATE psyche_v1 SET plan=?').run(JSON.stringify(old))
    a.feedback('old', 0, 'bad')
    db.close()
    const b = openBeing(f.connect(), config('Self'))
    const m = script(() => ({ kind: 'tool', action: { name: 'introspect', args: {} } }), 'two')
    await b.send({ ...t, event: 'new' }, m.provider)
    m.verify()
    expect(b.decision('old')).toEqual(old)
    expect(b.decision('new')).toMatchObject({
      version: 3,
      reasoningEffort: 'high',
      strategy: 'verify',
    })
    expect(m.inputs[0]!.system).toEqual(first.inputs[0]!.system)
    expect(m.inputs[1]!.history[0]!.result).toBe('Uneasy.')
    expect(m.inputs[1]!.system).not.toMatch(/Psyche|pleasure|Uneasy/i)
    expect(b.balance().interactive).toBe(988)
  } finally {
    f.close()
  }
})
