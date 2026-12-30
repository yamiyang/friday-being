import { teamNotes } from '../team.js'
import { test, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { initialize } from '../../packages/being/src/store.js'
const scope = { tenant: 'acme', owner: 'owner', id: 'alice' }
const owner = { audience: 'owner', session: 'first' } as const
const team = { audience: 'team', session: 'shared' } as const
const note = {
  id: 'private-incident',
  event: 'e1',
  source: 'op1',
  expected: 0,
  label: 'receipt',
  detail: 'private data',
  status: 'uncertain' as const,
}
import { memory } from '../../packages/being/src/memory.js'
test('directory carries short labels, handles and authorized associations, never details', () => {
  const db = new DatabaseSync(':memory:')
  const store = initialize(db, scope)
  const graph = memory(store, teamNotes)
  store.record(note, 0)
  const entries = graph.directory(owner, '')
  expect(JSON.stringify(entries)).not.toContain('private data')
  expect(entries[0]).toMatchObject({ label: 'receipt', status: 'uncertain', related: [] })
  expect(graph.recall(owner, '', entries[0]!.ref)).toMatchObject({ detail: 'private data' })
  expect(() => graph.recall({ ...owner, session: 'other' }, '', entries[0]!.ref)).toThrow(
    'UNAVAILABLE',
  )
  expect(graph.directory(team, '')).toEqual([])
  expect(() => graph.directory({ audience: 'other' as never, session: 's' }, '')).toThrow(
    'INVALID_VIEW',
  )
  store.grant(true)
  graph.associate(note.id, 'verify', 1)
  const list = graph.directory(owner, 'receipt')
  expect(list[0]?.related).toContain(list[1]?.ref)
  expect(list[1]?.label).toBe('Verify before retry')
  expect(() => graph.associate(note.id, 'unknown', 1)).toThrow('UNAVAILABLE')
  const [shared] = graph.directory(team, '')
  expect(graph.recall(team, '', shared!.ref).detail).toContain('original operation')
  expect(() => graph.recall(owner, '', shared!.ref)).toThrow('UNAVAILABLE')
  store.grant(false)
  expect(() => graph.recall(team, '', shared!.ref)).toThrow('UNAVAILABLE')
  store.grant(true)
  expect(() => graph.recall(team, '', shared!.ref)).toThrow('UNAVAILABLE')
  db.close()
})
test('recent entries win ties, old matches can be activated and private edits never perturb a team view', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  a.grant(true)
  const graph = memory(a, teamNotes)
  const before = graph.directory(team, '')
  for (let i = 0; i < 32; i++)
    a.record(
      { ...note, id: String(i), event: String(i), source: String(i), label: 'record-' + i + '!' },
      i,
    )
  const list = graph.directory(owner, '')
  expect(list.length).toBeLessThanOrEqual(12)
  expect(list[0]?.label).toBe('record-31!')
  expect(graph.directory(owner, 'record-0!')[0]?.label).toBe('record-0!')
  expect(graph.directory(team, '')).toEqual(before)
  db.close()
})

test('a mounted team rule remains discoverable in a full directory and links never point outside it', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  a.grant(true)
  const graph = memory(a, teamNotes)
  for (let i = 0; i < 20; i++) {
    const id = String(i)
    const revision = a.record({ ...note, id, event: id, source: id }, i)
    graph.associate(id, 'verify', revision)
  }
  const entries = graph.directory(owner, '')
  expect(entries).toHaveLength(12)
  expect(entries.find((e) => e.space === 'team')?.related).toHaveLength(11)
  db.close()
})
test('building an index does not load evidence blobs and a broken blob fails only at lookup', () => {
  const db = new DatabaseSync(':memory:')
  const a = initialize(db, scope)
  const graph = memory(a, teamNotes)
  a.record(note, 1)
  db.exec("UPDATE notes SET payload='malformed'")
  const [entry] = graph.directory(owner, '')
  expect(entry!.label).toBe('receipt')
  expect(() => graph.recall(owner, '', entry!.ref)).toThrow('UNAVAILABLE')
  db.close()
})

test('no preloaded team data, only caller-owned approved records with versioned handles', () => {
  const db = new DatabaseSync(':memory:')
  const store = initialize(db, scope)
  store.grant(true)
  expect(memory(store).directory(team, '')).toEqual([])
  const guide = {
    id: 'backup',
    revision: 1,
    label: 'Backup',
    detail: 'Store snapshots',
    status: 'verified' as const,
    proof: 'e1',
    source: 'policy',
    at: 1,
  }
  const graph = memory(store, [guide])
  const [ref] = graph.directory(team, '')
  guide.detail = 'changed'
  expect(graph.recall(team, '', ref!.ref).detail).toBe('Store snapshots')
  expect(() => memory(store, [guide]).recall(team, '', ref!.ref)).toThrow('UNAVAILABLE')
  expect(() => memory(store, [guide, guide])).toThrow('INVALID_TEAM_NOTE')
  expect(() => memory(store, [{ ...guide, status: 'claim' }])).toThrow('INVALID_TEAM_NOTE')
  expect(() => memory(store, [{ ...guide, revision: -1 }])).toThrow('INVALID_TEAM_NOTE')
  db.close()
})
