import { randomUUID } from 'node:crypto'
import { mkdirSync, chmodSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createLocalPolicy,
  openPersonal,
  readLocalPolicy,
  saveLocalPolicy,
  type LocalPolicy,
} from './personal.js'
import type { BodyAccess } from './index.js'
import { openAICompatible, type ModelProvider, type CompatibleOptions } from 'fridai-sdk'

export interface Identity {
  name: string
  gender: string
  persona: string
}
export interface Provider {
  baseURL: string
  apiKey: string
  model: string
  stream?: boolean
  tokenParameter?: 'max_tokens' | 'max_completion_tokens'
  timeoutMs?: number
  transport?: CompatibleOptions['transport']
}
export type Event =
  | { type: 'thinking' }
  | { type: 'text' | 'reasoning'; text: string }
  | { type: 'tool' | 'approval'; name: string; id: string; args: Record<string, string> }
  | { type: 'result'; name: string; id: string; result: string; failed?: true }
export type Reply =
  | { type: 'done'; steps: number; used: number; output: string }
  | { type: 'error'; code: string }

// Null means the saved mode is unreadable. LocalBody stays closed until the owner picks one.
export interface BodySettings {
  available: boolean
  terminal: boolean
  root: string
  policy: LocalPolicy | null
}

export function validateProvider(provider: Provider) {
  openAICompatible(provider)
}
export function openLibrary(home: string, env: NodeJS.ProcessEnv, cwd = resolve('.')) {
  const root = join(home, '.friday', 'being')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = join(root, 'memory.sqlite')
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!lstatSync(root).isDirectory() || (info && (!info.isFile() || info.nlink !== 1)))
    throw Error('INVALID_BEING_PATH')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec('PRAGMA busy_timeout=3000')
  function list(): Identity[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='beings'").get())
      return []
    return db
      .prepare(
        "SELECT name,gender,persona FROM beings WHERE space=json_array('local','self',name) ORDER BY rowid",
      )
      .all() as unknown as Identity[]
  }
  const resources = new Set<() => void>()
  function body(): BodySettings {
    let policy: LocalPolicy | null = null
    try {
      policy = readLocalPolicy(home)
    } catch {
      // Report the unreadable mode so the owner can replace it.
    }
    return {
      available: env.FRIDAY_BEING_BODY !== 'none',
      terminal: (env.FRIDAY_LOCAL_EXEC ?? '1') === '1',
      root: cwd,
      policy,
    }
  }
  return {
    list,
    body,
    lend(relationship: unknown, hours?: unknown) {
      saveLocalPolicy(home, createLocalPolicy(relationship, hours))
      return body()
    },
    open: (identity: Identity, config?: Provider) =>
      connectBeing(db, identity, env, home, cwd, resources, config),
    close: () => {
      for (const release of resources) release()
      resources.clear()
      db.close()
    },
  }
}
const providerErrors = new Map([
  ['transport_error', 'PROVIDER_NETWORK'],
  ['invalid_response', 'PROVIDER_RESPONSE'],
  ['http_401', 'PROVIDER_AUTH'],
  ['http_403', 'PROVIDER_AUTH'],
  ['http_429', 'PROVIDER_RATE_LIMIT'],
  ['http_408', 'TIMEOUT'],
  ['http_504', 'TIMEOUT'],
  ['timeout', 'TIMEOUT'],
])
// Same owner, key, limits and review policy as the Friday Being CLI.
// Nothing in this adapter edits a ChatInput or executes a proposed tool.
function connectBeing(
  db: DatabaseSync,
  identity: Identity,
  env: NodeJS.ProcessEnv,
  home: string,
  cwd: string,
  resources: Set<() => void>,
  config?: Provider,
) {
  const domain = env.FRIDAY_BEING_DOMAIN ?? 'general'
  const reviewer =
    config &&
    openAICompatible({
      ...config,
      model: env.FRIDAY_BEING_CRITIC_MODEL || config.model,
      allowTextStop: true,
    })
  const person = openPersonal(db, identity, env, home, cwd, Date.now, reviewer)
  const { scope } = person
  const space = JSON.stringify([scope.tenant, scope.owner, scope.id])
  function inspect(session: string) {
    const view = { audience: 'owner' as const, session }
    const state = person.psyche(domain)
    const learned = person.directory(view, '').map(({ ref }) => {
      const { label, detail, status, revision } = person.recall(view, '', ref)
      return { id: String(revision), label, text: detail, status }
    })
    // Being 0.7 exposes the current state via its API. The two timelines are
    // read-only projections of actual native events, never reconstructed runs.
    const recent = db
      .prepare(
        'SELECT finished,outcome,strategy FROM psyche_v1 WHERE space=? AND finished IS NOT NULL ORDER BY seq DESC LIMIT 128',
      )
      .all(space)
      .reverse()
    const dreams = db
      .prepare(
        "SELECT seq AS id,at,kind FROM life_v1 WHERE space=? AND kind IN ('sleep','dream') ORDER BY seq DESC LIMIT 50",
      )
      .all(space)
    const links = db
      .prepare(
        `SELECT a.label AS a,b.label AS b FROM dream_v1 d
     JOIN notes a ON a.space=d.space AND a.revision=d.a
     JOIN notes b ON b.space=d.space AND b.revision=d.b WHERE d.space=?`,
      )
      .all(space)
    return {
      at: Date.now(),
      state,
      life: person.life(),
      balance: { ...person.balance() },
      critic: person.criticStatus(),
      learned,
      recent,
      dreams,
      links,
    }
  }
  let current: string | undefined
  let pending: { session: string; id: string; finish: (allow: boolean) => void } | undefined
  function approve(session: string, id: string, allow: boolean) {
    if (!pending || pending.session !== session || pending.id !== id) return false
    pending.finish(allow)
    return true
  }
  const actor = config && openAICompatible({ ...config, allowTextStop: true })
  async function send(
    session: string,
    user: string,
    emit: (event: Event) => void,
    signal: AbortSignal,
  ): Promise<Reply> {
    if (!config) throw Error('MISSING_PROVIDER')
    if (person.balance().pending) return { type: 'error', code: 'BUSY' }
    current = session
    resources.add(person.release)
    const provider = actor!
    let steps = 0,
      action = '',
      code = 'RUN_FAILED'
    const visible: ModelProvider = {
      async *generate(input, request) {
        const prior = input.history.at(-1)
        if (prior)
          emit({
            type: 'result',
            id: action,
            name: prior.action.name,
            result: prior.result,
            ...(prior.failed && { failed: true as const }),
          })
        steps++
        emit({ type: 'thinking' })
        for await (const event of provider.generate(input, request)) {
          if (event.type === 'reasoning.delta') emit({ type: 'reasoning', text: event.text })
          if (event.type === 'text.delta' && event.text !== '')
            emit({ type: 'text', text: event.text })
          if (event.type === 'error')
            code =
              providerErrors.get(event.code) ??
              (event.code.startsWith('http_5') ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_REQUEST')
          if (event.type === 'completed' && event.reply.kind === 'tool') {
            const { name, args } = event.reply.action
            action = randomUUID()
            emit({
              type: 'tool',
              name,
              args: Object.fromEntries(
                Object.entries(args).filter(([, value]) => typeof value === 'string'),
              ),
              id: action,
            })
          }
          yield event
        }
      },
    }
    const review: BodyAccess['review'] = ({ name, args }) =>
      new Promise<boolean>((resolve) => {
        const cancel = () => finish(false)
        function finish(allow: boolean) {
          signal.removeEventListener('abort', cancel)
          pending = undefined
          resolve(allow)
        }
        pending = { session, id: action, finish }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          signal.throwIfAborted()
          emit({ type: 'approval', name, args, id: action })
        } catch {
          cancel()
        }
      })
    let access: BodyAccess | undefined
    try {
      access = person.access(session, review)
    } catch {
      return { type: 'error', code: 'BODY_UNAVAILABLE' }
    }
    const result = await person.send(
      { user, session, domain, event: randomUUID(), audience: 'owner' },
      visible,
      signal,
      access,
    )
    if (result.status === 'unsettled') person.hold(result.event)
    if (result.status === 'completed')
      return { type: 'done', steps, used: result.usage, output: result.output }
    const failure =
      result.status === 'failed'
        ? {
            denied: 'DENIED',
            step_limit_reached: 'STEP_LIMIT_REACHED',
            budget_exhausted: 'BUDGET_EXHAUSTED',
          }[result.output]
        : undefined
    return {
      type: 'error',
      code: failure ?? (result.status === 'deferred' ? 'BEING_BUDGET' : code),
    }
  }
  return {
    get tools() {
      return person.tools()
    },
    approve,
    send,
    inspect,
    drain: async () => {
      person.release()
      resources.delete(person.release)
      await person.drain()
    },
    busy: () => person.balance().pending !== null,
    viewing: (session: string) => current === session,
  }
}
