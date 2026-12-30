import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { openAICompatible, type CompatibleOptions, type ModelProvider } from 'fridai-sdk'
import { openBeing } from './index.js'

interface Host {
  home: string
  env: Record<string, string | undefined>
  input: Readable
  output: Writable
  uuid: () => string
  now: () => number
  transport?: CompatibleOptions['transport']
}
const help =
  'friday-being [chat | run "message" | status | memory | fund AMOUNT | reconcile EVENT USED | --help]\n'
function connect({ home, env, transport }: Host) {
  const path = join(home, '.friday', 'config.json')
  const profile = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8')).provider
    : {
        type: 'openai-compatible',
        model: env.FRIDAY_MODEL,
        baseURL: env.FRIDAY_BASE_URL,
        apiKeyEnv: 'FRIDAY_API_KEY',
      }
  const { type, baseURL, model, apiKeyEnv, stream, timeoutMs, tokenParameter } = profile
  if (
    type !== 'openai-compatible' ||
    !baseURL ||
    !model ||
    model === 'your-model-id' ||
    new URL(baseURL).hostname === 'gateway.example' ||
    !apiKeyEnv
  )
    throw Error('CONFIG')
  const apiKey = env[apiKeyEnv]
  if (!apiKey) throw Error('MISSING_KEY')
  const upstream = openAICompatible({
    baseURL,
    model,
    apiKey,
    transport,
    stream,
    tokenParameter,
    timeoutMs,
    allowTextStop: true,
  })
  let failure = ''
  const provider: ModelProvider = {
    async *generate(input, options) {
      for await (const e of upstream.generate(input, options)) {
        if (e.type === 'error') failure = e.code
        yield e
      }
    },
  }
  return { provider, failure: () => failure }
}

export async function main(argv: string[], host: Host): Promise<number> {
  const [command = 'chat', arg, value] = argv
  const print = (message: string) => host.output.write(message + '\n')
  if (command === '--help') {
    host.output.write(help)
    return 0
  }
  if (
    argv.length !==
      ({ chat: 1, run: 2, status: 1, memory: 1, fund: 2, reconcile: 3 } as Record<string, number>)[
        command
      ] &&
    argv.length !== 0
  ) {
    host.output.write(help)
    return 2
  }
  let db: DatabaseSync | undefined
  let error = 'Cannot open the personal SQLite store.'
  try {
    const name = host.env.FRIDAY_BEING_NAME ?? 'Friday'
    const root = join(host.home, '.friday', 'being')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const path = join(root, 'memory.sqlite')
    db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    const person = openBeing(db, {
      scope: { tenant: 'local', owner: 'self', id: name },
      identity: { name, gender: '', persona: '' },
      now: host.now,
      allowance: { interactive: 65536 },
      maxOutput: 2048,
      learnFromOwner: true,
    })
    const view = { session: host.uuid(), audience: 'owner' as const }
    if (command === 'memory') {
      print(JSON.stringify(person.directory(view, '')))
      return 0
    }
    if (command === 'status' || command === 'fund' || command === 'reconcile') {
      error = 'Invalid budget operation. Check status and the event ID.'
      if (command === 'fund') person.fund(Number(arg))
      if (command === 'reconcile') {
        if (!/^\d+$/.test(value!)) throw Error('INVALID_SETTLEMENT')
        person.reconcile(arg!, Number(value))
      }
      print(JSON.stringify(person.balance()))
      return 0
    }
    error = 'Check ~/.friday/config.json or set FRIDAY_BASE_URL, FRIDAY_MODEL and FRIDAY_API_KEY.'
    const model = connect(host)
    error = 'Unable to complete this request. Check the input and local status.'
    async function send(user: string) {
      if (!person.balance().pending) {
        const result = await person.send({ ...view, event: host.uuid(), user }, model.provider)
        if (result.status === 'completed') {
          print(result.output.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''))
          return 0
        }
        if (result.status === 'deferred') {
          print('Insufficient output allowance. Use status or fund AMOUNT.')
          return 1
        }
        if (result.status !== 'unsettled') {
          print('Request stopped (' + result.status + ').')
          return 1
        }
        print('Usage unresolved (' + model.failure() + ').')
      }
      print(
        'Check usage before sending again. Run reconcile ' +
          person.balance().pending +
          ' USED with the verified output tokens.',
      )
      return 1
    }
    if (command === 'run') return await send(arg!)
    const reader = createInterface({ input: host.input, output: host.output, historySize: 0 })
    try {
      print('Friday Being · ' + JSON.stringify(name) + ' · private memory on · /exit to quit')
      reader.prompt()
      for await (const line of reader) {
        const message = line.trim()
        if (message === '/exit') break
        if (message && (await send(message))) return 1
        reader.prompt()
      }
      return 0
    } finally {
      reader.close()
    }
  } catch (e) {
    print(
      e instanceof Error && e.message === 'MISSING_KEY'
        ? 'Set the API key environment variable named by apiKeyEnv (default FRIDAY_API_KEY).'
        : error,
    )
    return 2
  } finally {
    db?.close()
  }
}
