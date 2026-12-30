// Target invariants at the personal-host boundary in a disposable working copy.
import { cpSync, mkdtempSync, rmSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
const faults = [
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
