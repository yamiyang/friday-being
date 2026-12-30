import { test, expect } from 'vitest'
import { rank } from '../../packages/being/src/graph.js'
const rule = { key: 'team:rule', space: 'team', label: 'receipt' }
const guide = { key: 'team:guide', space: 'team', label: 'recovery' }
const incident = { key: 'alice:incident', space: 'alice', label: 'upload' }
const shared = { space: 'team', from: rule.key, to: guide.key, weight: 3 }
const privateLink = { space: 'alice', from: rule.key, to: incident.key, weight: 2 }
test('private associations cannot change another individual’s directory, scores or visible paths', () => {
  const bob = new Set(['bob', 'team'])
  const before = rank([rule, guide], [shared], bob, 'receipt')
  const after = rank([rule, guide, incident], [shared, privateLink], bob, 'receipt')
  expect(after).toEqual(before)
  expect(after).toEqual([
    { ...rule, score: 1, related: [guide.key] },
    { ...guide, score: 0.6, related: [rule.key] },
  ])
})
test('one bounded weighted hop, stable ties and both endpoints checked', () => {
  const spaces = new Set(['team', 'alice'])
  const list = rank([incident, guide, rule], [shared, privateLink], spaces, 'RECEIPT')
  expect(list.map((x) => x.key)).toEqual([rule.key, guide.key, incident.key])
  expect(list[1]?.score).toBeCloseTo(0.36)
  expect(list[2]?.score).toBeCloseTo(0.24)
  expect(
    rank([rule, incident, guide], [shared, privateLink], spaces, 'none').map((n) => n.key),
  ).toEqual([incident.key, guide.key, rule.key])
  expect(
    rank([rule], [shared, { ...shared, from: 'missing' }], spaces, 'receipt')[0]?.related,
  ).toEqual([])
})

test('a private edge between two visible shared topics stays invisible without its own grant', () => {
  const edge = { ...shared, space: 'alice' }
  const viewer = new Set(['bob', 'team'])
  expect(rank([rule, guide], [edge], viewer, 'receipt')).toEqual(
    rank([rule, guide], [], viewer, 'receipt'),
  )
})
