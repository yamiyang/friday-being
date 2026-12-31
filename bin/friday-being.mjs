#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { main } from '../dist/cli.js'

// Let Node print pending import warnings (notably node:sqlite) before readline draws the prompt.
await setImmediate()
process.exitCode = await main(process.argv.slice(2), {
  home: homedir(),
  cwd: process.cwd(),
  interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
  env: process.env,
  input: process.stdin,
  output: process.stdout,
  uuid: randomUUID,
  now: Date.now,
  keychain:
    process.platform === 'darwin'
      ? (service, account) =>
          execFileSync(
            '/usr/bin/security',
            ['find-generic-password', '-s', service, '-a', account, '-w'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 },
          ).trimEnd()
      : undefined,
})
