import { packPair } from './pack-pair.mjs'
import { execFileSync } from 'node:child_process'
import { cpSync, readdirSync, readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const { name, version, engines, bin, exports } = JSON.parse(readFileSync('package.json', 'utf8'))
const sdk = realpathSync('node_modules/@kinyo/harness')
const dependency = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'))
const stage = mkdtempSync(join(tmpdir(), 'friday-being-pack-'))
try {
  const manifest = {
    name,
    description: 'Friday Being, a persistent agent runtime and CLI powered by Friday Harness',
    repository: { type: 'git', url: 'git+https://github.com/yamiyang/friday-being.git' },
    version,
    engines,
    type: 'module',
    bin,
    exports,
    dependencies: { '@kinyo/harness': dependency.version },
    bundledDependencies: ['@kinyo/harness'],
    license: 'UNLICENSED',
  }
  for (const path of ['README.md', 'bin/friday-being.mjs']) cpSync(path, join(stage, path))
  for (const file of readdirSync('packages/being/src')) {
    if (!file.endsWith('.ts')) continue
    for (const ext of ['.js', '.d.ts']) {
      const path = join('dist', file.slice(0, -3) + ext)
      cpSync(path, join(stage, path))
    }
  }
  cpSync(sdk, join(stage, 'node_modules/@kinyo/harness'), { recursive: true })
  const archive = resolve('dist', 'kinyo-being-' + version + '.tgz')
  packPair(stage, manifest, archive)
  execFileSync(process.execPath, ['tests/check-cli.mjs', archive], { stdio: 'inherit' })
  console.log(archive)
} finally {
  rmSync(stage, { force: true, recursive: true })
}
