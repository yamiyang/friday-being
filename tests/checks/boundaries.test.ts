import { test, expect } from 'vitest'
import fc from 'fast-check'
import { globSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { rank } from '../../packages/being/src/graph.js'
import { DatabaseSync } from 'node:sqlite'
import { openBeing } from '../../packages/being/src/index.js'
test('production uses only local modules, SQLite, digests and the public SDK', () => {
  const files = globSync('packages/*/src/**/*.ts')
  expect(files.length).toBeGreaterThan(0)
  for (const path of files) {
    const src = readFileSync(path, 'utf8')
    if (path !== 'packages/being/src/model.ts')
      expect(src).not.toMatch(/\b(fetch|WebSocket|process|require|eval)\b|import\s*\(/)
    for (const { fileName } of ts.preProcessFile(src).importedFiles) {
      if (
        ['social', 'tasks', 'web'].some((name) => path === `packages/being/src/${name}.ts`) &&
        fileName === '@kinyo/harness/a2a'
      )
        continue
      if (
        path === 'packages/being/src/plan.ts' &&
        ['node:http', 'node:fs', 'node:path'].includes(fileName)
      )
        continue
      if (
        path === 'packages/being/src/model.ts' &&
        ['node:fs', 'node:path', 'node:child_process'].includes(fileName)
      )
        continue
      if (path === 'packages/being/src/runtime.ts' && fileName === 'node:async_hooks') continue
      if (
        path === 'packages/being/src/ipc.ts' &&
        ['node:net', 'node:timers/promises'].includes(fileName)
      )
        continue
      if (
        [
          'packages/being/src/client.ts',
          'packages/being/src/deletion.ts',
          'packages/being/src/ipc.ts',
          'packages/being/src/runtime.ts',
        ].includes(path) &&
        ['node:fs', 'node:path'].includes(fileName)
      )
        continue
      if (
        path === 'packages/being/src/cli.ts' &&
        ['node:fs', 'node:path', 'node:readline', 'node:stream'].includes(fileName)
      )
        continue
      expect(fileName).toMatch(/^(?:node:(sqlite|crypto)|@kinyo\/harness|\.\/[a-z]+\.js)$/)
    }
  }
})
test('cycles and hidden paths cannot alter visible activations', () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 3, maxLength: 30 }),
      (weights) => {
        const nodes = weights.map((_, i) => ({ key: String(i), label: 'rule', space: 'team' }))
        const cycle = weights.map((weight, i) => ({
          from: String(i),
          to: String((i + 1) % weights.length),
          space: 'team',
          weight,
        }))
        const hidden = cycle.map((e) => ({ ...e, space: 'owner', weight: 999 }))
        const visible = new Set(['team'])
        const plain = rank(nodes, cycle, visible, 'rule')
        expect(rank(nodes, [...cycle, ...hidden], visible, 'rule')).toEqual(plain)
        expect(plain.reduce((sum, n) => sum + n.score, 0)).toBeCloseTo(1.6 * weights.length)
      },
    ),
    { seed: 311, numRuns: 100 },
  )
})
test('duplicate deliveries in arbitrary order cannot replace verified evidence', () => {
  fc.assert(
    fc.property(fc.array(fc.boolean(), { maxLength: 20 }), (items) => {
      const db = new DatabaseSync(':memory:')
      try {
        const a = openBeing(db, { scope: { tenant: 't', owner: 'o', id: 'a' }, now: () => 1 })
        const first = {
          event: 'first',
          id: 'id',
          source: 'src',
          label: 'x',
          detail: 'pending',
          expected: 0,
          status: 'uncertain',
        } as const
        const last = {
          ...first,
          event: 'second',
          expected: 1,
          status: 'verified',
          proof: 'proof',
          detail: 'done',
        } as const
        a.record(first)
        a.record(last)
        for (const item of items) a.record(item ? first : last)
        expect(a.profile().revision).toBe(2)
        expect(a.directory({ session: 's', audience: 'owner' }, '')[0]!.status).toBe('verified')
      } finally {
        db.close()
      }
    }),
    { seed: 312, numRuns: 50 },
  )
})
