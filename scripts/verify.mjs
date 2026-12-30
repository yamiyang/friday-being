import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
const unit = process.argv[2] === 'unit'
if (unit) rmSync('coverage', { force: true, recursive: true })
const env = { PATH: process.env.PATH, HOME: resolve('.test-home'), NO_COLOR: '1' }
execFileSync(
  resolve('node_modules/.bin/vitest'),
  unit ? ['run'] : ['run', '--config', 'vitest.checks.ts'],
  { env, stdio: 'inherit' },
)
if (unit) execFileSync(process.execPath, ['scripts/coverage.mjs'], { env, stdio: 'inherit' })
