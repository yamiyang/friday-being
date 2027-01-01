import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import {
  type Action,
  openAICompatible,
  type CompatibleOptions,
  type ModelProvider,
  type ImageAttachment,
} from '@kinyo/harness'
import type { runtimeClient } from './client.js'
import { openLocalPlans } from './plan.js'
import { openPersonal, personalBodies, workspaceRestrictions } from './personal.js'

interface Host {
  home: string
  runtime?: () => Promise<ReturnType<typeof runtimeClient>>
  cwd: string
  interactive?: boolean
  env: Record<string, string | undefined>
  input: Readable
  output: Writable
  uuid: () => string
  now: () => number
  keychain?: (service: string, account: string) => string
  transport?: CompatibleOptions['transport']
}
const help =
  'friday-being [chat [--no-body|--trust] | run [--no-body|--trust] [--image PATH] "message" | serve | shutdown | channels-status | enroll | unenroll | turns | inspect SESSION ID | cancel SESSION ID | resolve SESSION ID NOTE | start | stop | tick | life | status | critic | psyche | sleep | memory | plan list|login|models|use|clear|disconnect | fund AMOUNT | hold EVENT | reconcile EVENT USED | --help]\n'
// A shell-independent credential reference must be bound to the saved destination.
function fromKeychain(home: string, lookup: Host['keychain'], baseURL: string, apiKeyEnv: string) {
  const file = join(home, '.friday', 'being', 'keychain.json')
  if (!lookup || !existsSync(file)) return
  const pin = JSON.parse(readFileSync(file, 'utf8'))
  if (
    pin.baseURL !== baseURL ||
    pin.apiKeyEnv !== apiKeyEnv ||
    ![pin.service, pin.account].every((value) => typeof value === 'string' && value.trim())
  )
    return
  try {
    return lookup(pin.service, pin.account)
  } catch {
    throw Error('KEYCHAIN_UNAVAILABLE')
  }
}
function connect({ home, env, transport, keychain }: Host) {
  const path = join(home, '.friday', 'config.json')
  const saved = existsSync(path)
  const profile = saved
    ? JSON.parse(readFileSync(path, 'utf8')).provider
    : {
        type: 'openai-compatible',
        model: env.FRIDAY_MODEL,
        baseURL: env.FRIDAY_BASE_URL,
        apiKeyEnv: 'FRIDAY_API_KEY',
      }
  const { type, baseURL, model, apiKeyEnv, stream, timeoutMs, tokenParameter, vision } = profile
  if (
    type !== 'openai-compatible' ||
    !baseURL ||
    !model ||
    model === 'your-model-id' ||
    new URL(baseURL).hostname === 'gateway.example' ||
    !apiKeyEnv
  )
    throw Error('CONFIG')
  const apiKey = env[apiKeyEnv] || (saved && fromKeychain(home, keychain, baseURL, apiKeyEnv))
  if (!apiKey) throw Error('MISSING_KEY')
  const shared = {
    baseURL,
    model,
    apiKey,
    transport,
    stream,
    tokenParameter,
    timeoutMs,
    vision,
    allowTextStop: true,
  }
  const upstream = openAICompatible({ ...shared, retryRejected: true })
  const reviewer = openAICompatible({ ...shared, model: env.FRIDAY_BEING_CRITIC_MODEL || model })
  let failure = ''
  const provider: ModelProvider = {
    async *generate(input, options) {
      failure = 'invalid_usage'
      for await (const e of upstream.generate(input, options)) {
        if (e.type === 'error') failure = e.code
        yield e
      }
    },
  }
  return { config: shared, provider, reviewer, failure: () => failure }
}

const mimeByExt: Record<string, ImageAttachment['mime']> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}
function readAttachments(files: readonly string[]): ImageAttachment[] | undefined {
  if (!files.length) return undefined
  return files.map((file) => {
    const mime = mimeByExt[extname(file).toLowerCase()]
    if (!mime) throw Error('INVALID_ATTACHMENT')
    let data: string
    try {
      data = readFileSync(file).toString('base64')
    } catch {
      throw Error('INVALID_ATTACHMENT')
    }
    if (!data) throw Error('INVALID_ATTACHMENT')
    return { mime, data }
  })
}
export async function main(argv: string[], host: Host): Promise<number> {
  const flags = new Set(['--no-body', '--trust'])
  if (flags.has(argv[0]!)) argv = ['chat', ...argv]
  const mode =
    (argv[0] === 'chat' || argv[0] === 'run') && flags.has(argv[1]!) ? argv[1] : undefined
  if (mode) argv = [argv[0]!, ...argv.slice(2)]
  const [command = 'chat', ...rest] = argv
  const files: string[] = []
  if (command === 'run') {
    const args: string[] = []
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--image') {
        const file = rest[++i]
        if (!file) {
          host.output.write(help)
          return 2
        }
        files.push(file)
      } else args.push(rest[i]!)
    }
    argv = [command, ...args]
  }
  const arg = argv[1]
  const value = argv[2]
  const print = (message: string) => host.output.write(message + '\n')
  if (command === '--help') {
    host.output.write(help)
    return 0
  }
  if (
    command !== 'plan' &&
    (flags.has(arg!) ||
      (argv.length !==
        (
          {
            chat: 1,
            turns: 1,
            enroll: 1,
            unenroll: 1,
            'channels-status': 1,
            inspect: 3,
            cancel: 3,
            resolve: 4,
            run: 2,
            psyche: 1,
            sleep: 1,
            status: 1,
            life: 1,
            start: 1,
            stop: 1,
            tick: 1,
            critic: 1,
            memory: 1,
            fund: 2,
            hold: 2,
            reconcile: 3,
          } as Record<string, number>
        )[command] &&
        argv.length !== 0))
  ) {
    host.output.write(help)
    return 2
  }
  let release: (() => Promise<void>) | undefined
  let db: DatabaseSync | undefined
  let drain: (() => Promise<void>) | undefined
  let end: (() => void) | undefined
  let plans: ReturnType<typeof openLocalPlans> | undefined
  let error = 'Cannot open the personal SQLite store.'
  try {
    const name = host.env.FRIDAY_BEING_NAME ?? 'Friday'
    if (command === 'enroll' || command === 'unenroll' || command === 'channels-status') {
      error =
        'Bring the Being online in Chat and unlock the OS key store. Check runtime compatibility.'
      const client = await host.runtime!()
      print(JSON.stringify(await client.call({ op: 'mailbox', action: command, name })))
      return 0
    }
    if (
      command === 'turns' ||
      command === 'inspect' ||
      command === 'cancel' ||
      command === 'resolve'
    ) {
      error = 'Unable to contact the local Being runtime.'
      const client = await host.runtime!()
      const task = { name, session: arg!, id: value! }
      const result = await client.call(
        command === 'turns'
          ? { op: 'recent', name }
          : command === 'inspect'
            ? { op: 'read', task, after: 0 }
            : command === 'resolve'
              ? { op: 'resolve', task, note: argv[3]! }
              : { op: 'cancel', task },
      )
      print(JSON.stringify(result))
      return 0
    }
    const root = join(host.home, '.friday', 'being')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const path = join(root, 'memory.sqlite')
    db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    // The foreground runner and the chat terminal can commit at the same time.
    db.exec('PRAGMA busy_timeout = 3000')
    plans = openLocalPlans(host.home, host.now, host.transport)
    if (command === 'plan') {
      error =
        'Usage: friday-being plan list | login PROVIDER [ACCOUNT] | models PROVIDER ACCOUNT | use PROVIDER ACCOUNT MODEL | clear | disconnect PROVIDER ACCOUNT'
      if (arg === 'login' && value && argv.length <= 4) {
        error =
          'Unable to connect your account. Start again and check the granted plan permissions.'
        const login = await plans.signIn(value, argv[3])
        print('Open this URL in a browser on this machine:')
        print(login.url)
        const account = await login.completed
        if (!account) throw Error('PLAN_CALLBACK')
        print('Connected account ' + account)
      } else if (arg === 'list' && argv.length === 2) print(JSON.stringify(plans.list()))
      else if (arg === 'models' && value && argv[3] && argv.length === 4)
        print(JSON.stringify(await plans.models(value, argv[3])))
      else if (arg === 'use' && value && argv[3] && argv[4] && argv.length === 5) {
        plans.select(name, value, argv[3], argv[4])
        print('Plan account selected for ' + name)
      } else if (arg === 'clear' && argv.length === 2) {
        plans.select(name, '', null, '')
        print('Plan selection cleared for ' + name)
      } else if (arg === 'disconnect' && value && argv[3] && argv.length === 4) {
        plans.disconnect(value, argv[3])
        print('Plan account disconnected from Friday.')
      } else throw Error('PLAN_COMMAND')
      return 0
    }
    let model: ReturnType<typeof connect> | undefined
    let modelError: unknown
    if (command === 'chat' || command === 'run') {
      try {
        model = connect(host)
      } catch (failure) {
        modelError = failure
      }
    }
    error = 'Check FRIDAY_BEING_TIMEZONE and the personal store.'
    const person = openPersonal(
      db,
      { name, gender: '', persona: '' },
      host.env,
      personalBodies(host.home, host.env, host.cwd, host.now),
      host.now,
      model?.reviewer,
      mode,
    )
    release = person.release
    drain = person.drain
    const checkIns = host.env.FRIDAY_BEING_CHECKINS === '1'
    const watch = { available: checkIns, allowCheckIn: checkIns }
    if (command === 'start') {
      print('Lifecycle running in the foreground. Use Ctrl+C or friday-being stop to exit.')
      await person.start(watch, () =>
        print('Checking in. I am here if you want to pick up our conversation.'),
      )
      return 0
    }
    if (command === 'stop') {
      person.stop()
      print('Stop requested. The local runner checks once per minute.')
      return 0
    }
    if (command === 'life' || command === 'tick') {
      print(JSON.stringify(command === 'tick' ? person.tick(watch) : person.life()))
      return 0
    }
    const domain = host.env.FRIDAY_BEING_DOMAIN ?? 'general'
    if (command === 'critic') {
      print(JSON.stringify(person.criticStatus()))
      return 0
    }
    if (command === 'psyche' || command === 'sleep') {
      if (command === 'sleep') person.sleep()
      print(JSON.stringify(person.psyche(domain)))
      return 0
    }
    const view = { session: host.uuid(), audience: 'owner' as const }
    // This terminal cannot resume a conversation, so its transcript ends here.
    end = () => person.endSession(view.session)
    if (command === 'memory') {
      print(JSON.stringify(person.directory(view, '')))
      return 0
    }
    if (
      command === 'status' ||
      command === 'fund' ||
      command === 'hold' ||
      command === 'reconcile'
    ) {
      error = 'Invalid budget operation. Check status and the event ID.'
      if (command === 'fund') person.fund(Number(arg))
      if (command === 'hold') person.hold(arg!)
      if (command === 'reconcile') {
        if (!/^\d+$/.test(value!)) throw Error('INVALID_SETTLEMENT')
        person.reconcile(arg!, Number(value))
      }
      print(
        JSON.stringify({
          ...person.balance(),
          life: person.life(),
          held: person.holds(),
          critic: person.criticStatus(),
        }),
      )
      return 0
    }
    const { pending } = person.balance()
    if (pending) {
      print(
        'A previous turn is pending. Only after it has stopped, keep its reserve and continue with friday-being hold ' +
          pending,
      )
      return 1
    }
    error = 'Check ~/.friday/config.json or set FRIDAY_BASE_URL, FRIDAY_MODEL and FRIDAY_API_KEY.'
    if (!model && !plans.selected(name)) throw modelError
    error = 'Cannot share this directory. Start in a project or pass --no-body.'
    person.access(view.session, review)
    error = 'Unable to complete this request. Check the input and local status.'
    let last: { event: string; revision: number } | undefined
    function describe() {
      const state = person.psyche(domain)
      print(
        'Psyche · ' +
          state.emotion +
          ' · pleasure ' +
          state.pleasure.toFixed(1) +
          ' · strategy ' +
          state.strategy +
          ' · mood ' +
          state.mood.toFixed(2) +
          ' · fatigue ' +
          Math.round(state.fatigue * 100) +
          '% · budget pressure ' +
          Math.round(state.pressure * 100) +
          '%',
      )
    }
    function rate(message: string) {
      const rating = message.slice('/feedback '.length)
      if (rating !== 'good' && rating !== 'bad' && rating !== 'clear')
        print('Usage: /feedback good|bad|clear')
      else if (!last) print('No delivered reply to rate in this conversation.')
      else {
        last.revision = person.feedback(last.event, last.revision, rating)
        describe()
      }
    }
    async function send(user: string, attached: readonly string[] = []) {
      last = undefined
      const event = host.uuid()
      const attachments = readAttachments(attached)
      if (host.runtime) {
        error = 'Unable to reach the shared Being. Check friday-being turns before sending again.'
        const client = await host.runtime()
        const task = { name, session: view.session, id: event }
        const controller = new AbortController()
        const reply = await client.send(
          {
            ...task,
            identity: person.profile(),
            cwd: host.cwd,
            model: model?.config,
            message: user,
            ...(attachments?.length ? { attachments } : {}),
            ...workspaceRestrictions(host.env, mode),
          },
          (e) => {
            if (e.type === 'approval') {
              void review(e, controller.signal)
                .then((allow) => client.call({ op: 'approve', task, id: e.id, allow }))
                .catch(() => controller.abort())
            }
          },
          controller.signal,
        )
        if (reply.type === 'error') {
          print(reply.code + ' · ' + reply.text)
          return command === 'chat' ? 0 : 1
        }
        last = { event, revision: 0 }
        print(reply.output.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''))
        return 0
      }
      const result = await person.send(
        { ...view, event, domain, user, ...(attachments?.length ? { attachments } : {}) },
        plans!.provider(name) ?? model!.provider,
        undefined,
        person.access(view.session, review),
      )
      if (result.status === 'completed') {
        last = { event, revision: 0 }
        print(result.output.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''))
        return 0
      }
      if (result.status === 'deferred') {
        print('Insufficient output allowance. Use status or fund AMOUNT.')
        return 1
      }
      const stopped: Record<string, string> = {
        denied: 'Action denied. This turn has stopped.',
        step_limit_reached: 'Step limit reached. This turn stopped before finishing.',
        budget_exhausted: 'Output token budget exhausted. Use status or fund AMOUNT.',
        CONTEXT_LIMIT: 'The message does not fit in the context. Shorten it or start again.',
      }
      if (result.status === 'failed' && Object.hasOwn(stopped, result.output)) {
        print(stopped[result.output]!)
        return command === 'chat' ? 0 : 1
      }
      // Nothing else cancels a turn here.
      if (result.status === 'cancelled') {
        print('Time limit reached. This turn stopped before finishing.')
        return command === 'chat' ? 0 : 1
      }
      if (result.status !== 'unsettled') {
        print('Request stopped (' + result.status + ').')
        return 1
      }
      person.hold(result.event)
      print(
        'Request failed (' +
          (model?.failure() ?? 'plan') +
          '). Usage unknown. Reservation held for ' +
          result.event +
          '.',
      )
      print(
        'Available output tokens: ' +
          (person.balance().interactive ?? 'unlimited') +
          '. No automatic retry.',
      )
      return command === 'chat' ? 0 : 1
    }
    const reader = createInterface({
      input: host.input,
      output: host.output,
      historySize: 0,
      prompt: 'You > ',
    })
    async function review(action: Action, signal: AbortSignal) {
      if (!host.interactive) return false
      const args = JSON.stringify(action.args).replace(
        /[\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
        (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
      )
      return new Promise<boolean>((resolve) => {
        const closed = () => resolve(false)
        reader.once('close', closed)
        reader.question(
          'Approve ' + action.name + ' ' + args + '? [y/N] ',
          { signal },
          (answer) => {
            reader.off('close', closed)
            resolve(/^(y|yes)$/i.test(answer.trim()))
          },
        )
      })
    }
    try {
      if (command === 'run') return await send(arg!, files)
      const lent = person.lent()
      const trusted = mode === '--trust' ? ' · FULL TRUST' : ''
      for (const { name: body, policy, type } of lent ?? []) {
        const until =
          policy!.relationship === 'borrowed'
            ? ' · until ' + new Date(policy!.expiresAt).toISOString()
            : ''
        print(
          type === 'local'
            ? 'LocalBody (' +
                policy!.relationship +
                ' · current directory' +
                until +
                ') · host commands are not sandboxed' +
                trusted
            : 'Body ' + body + ' (' + policy!.relationship + ' · ' + type + until + ')' + trusted,
        )
      }
      if (!lent?.length)
        print(
          lent
            ? 'No Body · nothing is lent or the lease has ended · change it with friday body mode --being ' +
                JSON.stringify(name)
            : 'No Body',
        )
      print('Friday Being · ' + JSON.stringify(name) + ' · private memory on')
      print('Available output tokens: ' + (person.balance().interactive ?? 'unlimited'))
      print(
        'Critic · ' +
          person.criticStatus().remaining +
          ' tokens available today · /critic for details',
      )
      print('Local commands · /life · /psyche · /sleep · /feedback good|bad|clear')
      print('Type a message and press Enter · /exit to quit')
      reader.prompt()
      for await (const line of reader) {
        const message = line.trim()
        if (message === '/exit') break
        if (message === '/life') print(JSON.stringify(person.life()))
        else if (message === '/critic') {
          const stats = person.criticStatus()
          print(
            'Critic · ' +
              stats.attempts +
              '/' +
              stats.limit +
              ' reviews · ' +
              stats.accepted +
              ' accepted · ' +
              stats.spent +
              '/' +
              stats.dailyTokens +
              ' tokens used or reserved today (UTC)',
          )
        } else if (message === '/psyche' || message === '/sleep') {
          if (message === '/sleep') person.sleep()
          describe()
        } else if (message.startsWith('/feedback')) rate(message)
        else if (message && (await send(message))) return 1
        reader.prompt()
      }
      return 0
    } finally {
      reader.close()
    }
  } catch (e) {
    if (e instanceof Error && e.message === 'INVALID_CRITIC_LIMIT')
      error = 'Set FRIDAY_BEING_CRITIC_TOKENS to a nonnegative integer.'
    if (e instanceof Error && e.message === 'INVALID_LOCAL_POLICY')
      error =
        'Cannot read the LocalBody mode. Save one with friday body mode MODE --being NAME or pass --no-body.'
    if (e instanceof Error && e.message === 'KEYCHAIN_UNAVAILABLE')
      error =
        'Unable to read the configured macOS Keychain entry. Check that your login keychain is unlocked.'
    if (e instanceof Error && e.message === 'INVALID_ATTACHMENT')
      error = 'Attach readable PNG, JPEG or WebP image files with --image PATH.'
    print(
      e instanceof Error && e.message === 'MISSING_KEY'
        ? 'Set the API key environment variable named by apiKeyEnv (default FRIDAY_API_KEY).'
        : error,
    )
    return 2
  } finally {
    await release?.()
    await drain?.()
    end?.()
    plans?.close()
    db?.close()
  }
}
