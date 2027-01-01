#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { listenRuntime, runtimeClient, ensureRuntime } from '../dist/client.js'
import { main } from '../dist/cli.js'

// Let Node print pending import warnings (notably node:sqlite) before readline draws the prompt.
await setImmediate()
const args = process.argv.slice(2)
const home = homedir()
if (args.length === 1 && args[0] === 'serve') {
  try {
    const server = await listenRuntime(home, process.env, fetch)
    const close = () => void server.close()
    process.once('SIGTERM', close)
    process.once('SIGINT', close)
    console.log('Friday Being runtime online.')
  } catch {
    console.error(
      'Cannot start the local Being runtime. Check the data directory and running service.',
    )
    process.exitCode = 1
  }
} else if (args.length === 1 && args[0] === 'shutdown') {
  try {
    if (!(await runtimeClient(home).call({ op: 'shutdown' }))) throw Error()
    console.log('Runtime stopped.')
  } catch {
    console.error('Runtime offline or busy.')
    process.exitCode = 1
  }
} else
  process.exitCode = await main(args, {
    runtime: () =>
      ensureRuntime(home, () => {
        spawn(process.execPath, [process.argv[1], 'serve'], {
          detached: true,
          stdio: 'ignore',
        }).unref()
      }),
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
