import { execFileSync } from 'node:child_process'
import { cpSync, readFileSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const { name, version, engines, bin, exports } = JSON.parse(readFileSync('package.json', 'utf8'))
const sdk = realpathSync('node_modules/fridai-sdk')
const dependency = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'))
const stage = mkdtempSync(join(tmpdir(), 'friday-being-pack-'))
try {
  const manifest = {
    name,
    version,
    engines,
    type: 'module',
    bin,
    exports,
    dependencies: { 'fridai-sdk': dependency.version },
    bundledDependencies: ['fridai-sdk'],
    license: 'UNLICENSED',
  }
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2))
  for (const path of ['README.md', 'bin', 'dist'])
    cpSync(path, join(stage, path), { recursive: true, filter: (file) => !file.endsWith('.tgz') })
  cpSync(sdk, join(stage, 'node_modules/fridai-sdk'), { recursive: true })
  const packed = execFileSync(
    'npm',
    ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', resolve('dist')],
    { cwd: stage, encoding: 'utf8' },
  )
  const archive = resolve('dist', JSON.parse(packed)[0].filename)
  execFileSync(process.execPath, ['tests/check-cli.mjs', archive], { stdio: 'inherit' })
  console.log(archive)
} finally {
  rmSync(stage, { force: true, recursive: true })
}
