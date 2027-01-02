// Target invariants at the personal-host boundary in a disposable working copy.
import { cpSync, mkdtempSync, rmSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
const faults = [
  ['index', 'prompt: {', 'prompt: { projectRules: JSON.stringify(internal),'],
  ['psyche', 'execute: () => introspect(read())', 'execute: () => JSON.stringify(read())'],
  ['hosted', 'state = snapshot(host)', 'state = snapshot(transient())'],
  ['hosted', 'const count = 24', 'const count = 6'],
  [
    'index',
    "if (standardTurn) grants.push('introspect', ...sessionTools)",
    'if (standardTurn) grants.push(...sessionTools)',
  ],
  ['psyche', "return 'low'", "return 'medium'"],
  ['memory', "if (strategy === 'verify')", 'if (true)'],
  ['memory', 'entry.status !== note.status', 'true'],
  ['memory', "if (strategy === 'explore')", 'if (false)'],
  ['memory', 'ranked.slice(0, 12)', 'ranked.slice(0, 6)'],
  ['index', 'mind.psyche().fatigue < 0.6', 'true'],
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
  ['memory', "const personal = audience !== 'team'", 'const personal = false'],
  ['memory', 'if (profile.team)', 'if (true)'],
  ['memory', 'profile.policy,', '0,'],
  ['graph', '!spaces.has(edge.space)', 'false'],
  ['store', "throw Error('FORGOTTEN')", 'return 0'],
  ['store', "throw Error('STALE_REVISION')", 'return 0'],
  ['ledger', 'available !== null && available < amount', 'false'],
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
  ['social', '(channel.endToEnd || !!person.plaintext)', 'true'],
  ['social', '(!channel || entry.person.channel === channel)', 'true'],
  ['social', 'path.at(-1) === sender', 'true'],
  ['social', '!path.includes(self)', 'true'],
  ['social', 'path.length <= MAX_HOPS', 'true'],
  ['social', 'new Set(path).size === path.length', 'true'],
  ['social', 'if (count >= MAX_OPEN)', 'if (false)'],
  ['social', 'if (reached === action.args.to)', 'if (true)'],
  ['social', 'if (owner === undefined) {', 'if (true) {'],
  ['social', "contact.owner || canonicalThread ? 'owner' : 'peer'", "'owner'"],
  ['social', 'tools: [tools],', 'tools: [],'],
  ['social', '<= peerTurnsPerDay', '<= Infinity'],
  ['social', 'if (!known(principal))', 'if (false)'],
  ['social', 'if (loan) tasks.touch(principal, task.id)', ''],
  ['social', 'detached: true', 'detached: undefined'],
  ['social', '(await options.verify?.(guardian, challenge, signature)) === true', 'true'],
  ['social', 'if (current() &&', 'if ('],
  ['social', '&& current())', ')'],
  ['social', '!running.has(task.id)', 'true'],
  ['social', 'signal.throwIfAborted()', ''],
  ['tasks', 'open(0)', '[]'],
  ['tasks', "value->>'role'='ROLE_USER'", 'true'],
  ['web', 'new URL(url).origin !== new URL(target.origin).origin', 'false'],
  ['web', 'headers: target.headers', 'headers: {}'],
  ['web', '!card.capabilities.streaming', 'false'],
  ['web', 'request.params.tenant = tenant', ''],
  ['web', 'found.catch(() => known.delete(origin))', 'found.catch(() => {})'],
  ['web', '!server || !port', '!server'],
  ['client', 'Date.now, { verify })', 'Date.now)'],
  ['client', '(await options.verify?.(signer!, challenge, signature)) === true', 'true'],
  ['social', "contact.access === 'chat' && !localPeer ? undefined", 'false ? undefined'],
  ['social', "restricted: contact.access === 'delegate'", 'restricted: false'],
  ['client', 'bodyOwners?.[name] ?? owner', 'owner'],
  ['online', 'if (!restoring) saved.invalidate', 'if (false) saved.invalidate'],
  ['client', 'guardian: owner', 'guardian: undefined'],
  ['client', 'const result = lane.tail.then(start)', 'const result = start()'],
  ['client', 'guest === 0 && ', ''],
  ['client', 'await disconnect?.()', ''],
  [
    'client',
    "if (result.status === 'unsettled') person.hold(result.event)\n              return",
    'return',
  ],
]
const cwd = mkdtempSync('.controls-mutation-')
try {
  for (const path of ['packages', 'tests', 'vitest.config.ts', 'tsconfig.json', 'package.json'])
    cpSync(path, resolve(cwd, path), { recursive: true })
  symlinkSync(resolve('node_modules'), resolve(cwd, 'node_modules'), 'dir')
  // Always validate the whole baseline. A single failing assertion kills a mutant.
  // Fall back to the full suite before declaring any survivor.
  let last = ''
  function run(file) {
    const focus = { index: 'agent', dream: 'background', client: 'connect', online: 'runtime' }
    const tests = file ? ['tests/unit/' + (focus[file] ?? file) + '.test.ts'] : ['tests/unit']
    if (file === 'social') tests.push('tests/unit/connect.test.ts')
    const result = spawnSync(
      resolve('node_modules/.bin/vitest'),
      ['run', '--no-coverage', '--maxWorkers=1', '--bail=1', ...tests],
      {
        cwd,
        encoding: 'utf8',
        timeout: 180000,
        env: { PATH: process.env.PATH, HOME: resolve(cwd), NO_COLOR: '1' },
      },
    )
    if (result.status === 0) return true
    const log = result.stdout + result.stderr
    last = log
    assert.equal(result.status, 1, log)
    assert.match(log, /Tests\s+\d+ failed/, log)
    return false
  }
  assert(run(), 'Baseline failed\n' + last)
  for (const [file, from, to] of faults) {
    const path = resolve(cwd, 'packages/being/src', file + '.ts')
    const source = readFileSync(path, 'utf8')
    assert(source.includes(from), from)
    writeFileSync(path, source.replace(from, to))
    assert(!run(file) || !run(), 'Survived in ' + file + ' at ' + from)
    writeFileSync(path, source)
  }
  console.log('Targeted mutations rejected', faults.length, '/', faults.length)
} finally {
  rmSync(cwd, { force: true, recursive: true })
}
