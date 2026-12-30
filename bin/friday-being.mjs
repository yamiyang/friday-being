#!/usr/bin/env node
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { main } from '../dist/cli.js'
process.exitCode = await main(process.argv.slice(2), {
  home: homedir(),
  env: process.env,
  input: process.stdin,
  output: process.stdout,
  uuid: randomUUID,
  now: Date.now,
})
