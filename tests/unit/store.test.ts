import { initialize, DEFAULT_INTERACTIVE_ALLOWANCE } from '../../packages/being/src/store.js'
import { expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
const scope = { tenant: 'acme', owner: 'yami', id: 'alice' }
const identity = { name: 'Alice', gender: 'female', persona: 'writer' }
test('the first open creates a versioned SQLite store and only seeds identity once', () => {
  const db = new DatabaseSync(':memory:')
  initialize(db, scope)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 })
  db.close()
})

test('refuses unsupported versions, unrelated databases and invalid scopes', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA user_version=4')
  expect(() => initialize(db, scope)).toThrow('UNSUPPORTED_STORE')
  db.exec('PRAGMA user_version=0; CREATE TABLE unrelated (id TEXT)')
  expect(() => initialize(db, scope)).toThrow('UNSUPPORTED_STORE')
  db.close()
})
test('reopening preserves the original owner-bound identity and starts the team grant closed', () => {
  const db = new DatabaseSync(':memory:')
  initialize(db, scope)
  expect(db.prepare("select name from sqlite_master where name='beings'").get()).toEqual({
    name: 'beings',
  })
  db.close()
})
test('separates the same ID across tenants and owners', () => {
  const db = new DatabaseSync(':memory:')
  const original = initialize(db, scope, identity)
  expect(original.profile()).toEqual({ ...identity, team: false, policy: 0, revision: 0 })
  const changed = { ...identity, name: 'changed' }
  expect(initialize(db, scope, changed).profile().name).toBe('Alice')
  expect(initialize(db, { ...scope, owner: 'another' }).profile().name).toBe('Friday')
  expect(initialize(db, { ...scope, tenant: 'elsewhere' }).profile().name).toBe('Friday')
  expect(() => initialize(db, { ...scope, id: ' ' })).toThrow('INVALID_INPUT')
  expect(() => initialize(db, scope, { ...identity, name: '' })).toThrow('INVALID_INPUT')
  expect(() => initialize(db, scope, { ...identity, gender: 1 as never })).toThrow('INVALID_INPUT')
  db.close()
})
const missing = {
  event: 'e1',
  id: 'm1',
  source: 'op-1',
  expected: 0,
  label: 'upload',
  detail: 'no receipt',
  status: 'uncertain' as const,
}
const fixed = {
  ...missing,
  event: 'e2',
  expected: 1,
  status: 'verified' as const,
  detail: 'stored',
  proof: 'receipt:1',
}
test('new evidence supersedes uncertainty once and stale or conflicting delivery rolls back', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  expect(a.record(missing, 1)).toBe(1)
  expect(a.record(fixed, 2)).toBe(2)
  expect(a.record({ ...fixed }, 3)).toBe(2)
  expect(a.record(missing, 4)).toBe(1)
  expect(a.profile().revision).toBe(2)
  expect(a.notes().map((n) => a.evidence(n.id, n.revision))).toEqual([
    {
      id: 'm1',
      source: 'op-1',
      label: 'upload',
      detail: 'stored',
      status: 'verified',
      proof: 'receipt:1',
      revision: 2,
      at: 2,
    },
  ])
  expect(() => a.record({ ...fixed, detail: 'conflict' }, 3)).toThrow('EVENT_CONFLICT')
  expect(() => a.record({ ...fixed, event: 'new' }, 3)).toThrow('STALE_REVISION')
  expect(() => a.record({ ...fixed, event: 'new', expected: 2, source: 'other' }, 3)).toThrow(
    'SOURCE_CHANGED',
  )
  expect(() => a.record({ ...fixed, event: 'new', expected: 2, proof: '' }, 3)).toThrow(
    'INVALID_INPUT',
  )
  expect(() =>
    a.record({ ...fixed, event: 'new', expected: 2, status: 'guess' as never }, 3),
  ).toThrow('INVALID_INPUT')
  expect(() =>
    a.record({ ...fixed, event: 'new', expected: 2, label: 'x'.repeat(129) }, 3),
  ).toThrow('INVALID_INPUT')
  expect(a.profile().revision).toBe(2)
  db.close()
})
test('forget invalidates the source and the node, including old events and renamed imports', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  expect(a.record(missing, 1)).toBe(1)
  expect(() => a.forget('m1', 0)).toThrow('STALE_REVISION')
  expect(() => a.forget('unknown', 1)).toThrow('STALE_REVISION')
  a.forget('m1', 1)
  expect(a.profile().revision).toBe(2)
  expect(a.notes()).toEqual([])
  for (const change of [{}, { id: 'm2' }, { source: 'op-2' }])
    expect(() => a.record({ ...missing, ...change }, 2)).toThrow('FORGOTTEN')
  expect(initialize(db, { ...scope, id: 'bob' }).record(missing, 1)).toBe(1)
  db.close()
})
test('team grant transitions rotate only the recipient policy', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  a.grant(true)
  expect(a.profile().team).toBe(true)
  a.grant(true)
  expect(a.profile().policy).toBe(1)
  a.grant(false)
  expect(a.profile().policy).toBe(2)
  expect(initialize(db, { ...scope, id: 'bob' }).profile().policy).toBe(0)
  db.close()
})
test('a private association needs current team access and cannot outlive its source', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  a.record(missing, 1)
  expect(() => a.link('m1', 'rule', 1)).toThrow('TEAM_DENIED')
  a.grant(true)
  expect(() => a.link('m1', 'rule', 0)).toThrow('STALE_REVISION')
  a.link('m1', 'rule', 1)
  a.link('m1', 'rule', 1)
  expect(a.profile().revision).toBe(2)
  expect(a.links()).toEqual([{ from: 'private:m1', to: 'team:rule', space: 'private', weight: 1 }])
  a.forget('m1', 1)
  expect(a.links()).toEqual([])
  db.close()
})
test('external strings cannot coerce access grants or create truncated scope identifiers', () => {
  const db = new DatabaseSync(':memory:')
  expect(() => initialize(db, { ...scope, id: 'x\0y' })).toThrow('INVALID_INPUT')
  const a = initialize(db, scope)
  expect(() => a.grant('1' as never)).toThrow('INVALID_INPUT')
  expect(a.profile().team).toBe(false)
  db.close()
})

test('forgetting a source tombstones all of its siblings even under reassigned sources', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  a.record(missing, 1)
  a.record({ ...missing, event: 'e2', id: 'sibling' }, 2)
  a.forget('m1', 1)
  expect(() =>
    a.record({ ...missing, id: 'sibling', source: 'replacement', event: 'e3' }, 3),
  ).toThrow('FORGOTTEN')
  db.close()
})
test('a store with the right version but wrong application identity is rejected', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA user_version=3')
  expect(() => initialize(db, scope)).toThrow('UNSUPPORTED_STORE')
  db.close()
})

test('version 1 and 2 stores top up existing interactive wallets once to the new default', () => {
  const db = new DatabaseSync(':memory:')
  initialize(db, scope)
  const key = JSON.stringify(['acme', 'yami', 'alice'])
  const rich = JSON.stringify(['acme', 'yami', 'rich'])
  db.prepare('INSERT INTO wallets VALUES(?,?,?,NULL)').run(key, 65000, 0)
  db.prepare('INSERT INTO wallets VALUES(?,?,?,NULL)').run(rich, 3000000, 0)
  db.exec('PRAGMA user_version=1')
  initialize(db, scope)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 })
  expect(db.prepare('SELECT interactive FROM wallets WHERE space=?').get(key)).toEqual({
    interactive: DEFAULT_INTERACTIVE_ALLOWANCE,
  })
  expect(db.prepare('SELECT interactive FROM wallets WHERE space=?').get(rich)).toEqual({
    interactive: 3000000,
  })
  initialize(db, scope)
  expect(db.prepare('SELECT interactive FROM wallets WHERE space=?').get(rich)).toEqual({
    interactive: 3000000,
  })
  db.close()
})

test('a version 2 store tops up a partially spent wallet to the new default once', () => {
  const db = new DatabaseSync(':memory:')
  initialize(db, scope)
  const key = JSON.stringify(['acme', 'yami', 'alice'])
  db.prepare('INSERT INTO wallets VALUES(?,?,?,NULL)').run(key, 818573, 0)
  db.exec('PRAGMA user_version=2')
  initialize(db, scope)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 })
  expect(db.prepare('SELECT interactive FROM wallets WHERE space=?').get(key)).toEqual({
    interactive: DEFAULT_INTERACTIVE_ALLOWANCE,
  })
  initialize(db, scope)
  expect(db.prepare('SELECT interactive FROM wallets WHERE space=?').get(key)).toEqual({
    interactive: DEFAULT_INTERACTIVE_ALLOWANCE,
  })
  db.close()
})
