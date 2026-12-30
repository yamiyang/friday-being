// Target invariants at the personal-host boundary in a disposable working copy.
import { cpSync, mkdtempSync, rmSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
const faults = [
  ['index', 'prompt: {', 'prompt: { projectRules: JSON.stringify(internal),'],
  ['psyche', 'execute: () => introspect(read())', 'execute: () => JSON.stringify(read())'],
  ['hosted', 'state = snapshot(host)', 'state = snapshot(transient())'],
  ['hosted', 'tired(state) ? 6 : 24', '24'],
  ['index', "if (internal) grants.push('introspect')", ''],
  ['psyche', 'focused: tired(state)', 'focused: false'],
  ['memory', "if (strategy === 'verify')", 'if (true)'],
  ['memory', 'entry.status !== note.status', 'true'],
  ['memory', "if (strategy === 'explore')", 'if (false)'],
  ['memory', '!focused || i < 6 || n.score > 0', '!focused || i < 6'],
  [
    'memory',
    'const current = project(view, query, strategy, focused)',
    'const current = project(view, query, strategy, false)',
  ],
  ['lifecycle', 'days.size >= 5', 'false'],
  ['lifecycle', "state.phase !== 'awake' || busy()", "state.phase !== 'awake'"],
  ['lifecycle', 'allowCheckIn === true', 'true'],
  ['lifecycle', 'state.localHour >= 9', 'true'],
  ['lifecycle', 'at - 20 * hour', 'at'],
  ['lifecycle', 'at - Number(watch.seen) <= maxGap', 'true'],
  ['psyche', 'const gain = 1 - adaptation', 'const gain = 1'],
  ['dream', 'a.degree >= 3', 'false'],
  ['critic', 'budget.attempts >= limit', 'false'],
  ['critic', 'budget.remaining < reserve', 'false'],
  ['critic', "v.attribution !== 'strategy'", 'false'],
  ['critic', 'range(v.confidence, 0.7)', 'range(v.confidence, 0.1)'],
  ['critic', 'current() &&', 'true &&'],
  ['psyche', 'f.revision IS NULL AND c.space', 'c.space'],
  ['memory', "const personal = audience === 'owner'", 'const personal = true'],
  ['memory', 'if (profile.team)', 'if (true)'],
  ['memory', 'profile.policy,', '0,'],
  ['graph', '!spaces.has(edge.space)', 'false'],
  ['store', "throw Error('FORGOTTEN')", 'return 0'],
  ['store', "throw Error('STALE_REVISION')", 'return 0'],
  ['ledger', 'wallet[activity] < amount', 'false'],
  ['ledger', "throw Error('DUPLICATE_EVENT')", 'return true'],
  ['ledger', 'used > Number(row.reserved)', 'false'],
  ['index', 'if (outstanding)', 'if (false)'],
  ['index', 'learnFromOwner === true', 'true'],
  ['psyche', 'row.domain === domain', 'true'],
  ['psyche', 'row.rested) {', 'true) {'],
  ['psyche', "AND outcome='delivered'", ''],
  ['psyche', '!seen.has(row.source)', 'true'],
  ['psyche', '0.4 * confidence', '0.4 * 1'],
  ['memory', "strategy === 'verify' ? 'uncertain' : 'claim'", "'claim'"],
]
const cwd = mkdtempSync('.controls-mutation-')
try {
  for (const path of ['packages', 'tests', 'vitest.config.ts', 'tsconfig.json', 'package.json'])
    cpSync(path, resolve(cwd, path), { recursive: true })
  symlinkSync(resolve('node_modules'), resolve(cwd, 'node_modules'), 'dir')
  function run() {
    const result = spawnSync(resolve('node_modules/.bin/vitest'), ['run', '--no-coverage'], {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      env: { PATH: process.env.PATH, HOME: resolve(cwd), NO_COLOR: '1' },
    })
    if (result.status === 0) return true
    const log = result.stdout + result.stderr
    assert.equal(result.status, 1, log)
    assert.match(log, /Tests\s+\d+ failed/, log)
    return false
  }
  assert(run(), 'Baseline failed')
  for (const [file, from, to] of faults) {
    const path = resolve(cwd, 'packages/being/src', file + '.ts')
    const source = readFileSync(path, 'utf8')
    assert(source.includes(from), from)
    writeFileSync(path, source.replace(from, to))
    assert(!run(), 'Survived in ' + file + ' at ' + from)
    writeFileSync(path, source)
  }
  console.log('Targeted mutations rejected', faults.length, '/', faults.length)
} finally {
  rmSync(cwd, { force: true, recursive: true })
}
