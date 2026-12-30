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
