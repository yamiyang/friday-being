import { openLocalPlans, type PlanProvider } from './plan.js'
import {
  auxiliaryModel,
  mainModel,
  modelConfig,
  validateAuxiliary,
  type Keychain,
  type ModelEndpoint,
} from './model.js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, chmodSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openPersonal, personalBodies, workspaceRestrictions } from './personal.js'
import { memoTools, openMemoStore, type MemoStore } from './memo.js'
import { deleteBeingData, type DeleteSummary } from './deletion.js'
import { runtimeClient, ensureRuntime } from './ipc.js'
import type { BodyAccess, Display } from './index.js'
import { durableTasks } from './tasks.js'
import { groupToolsFromEnv, type GroupTransport } from './group.js'
import { digest, text } from './store.js'
import {
  openSessions,
  conversationMeta,
  type SessionSummary,
  type SessionMessage,
  type Thread,
} from './conversations.js'
import {
  parseConsent,
  explainFailure,
  localize,
  openAICompatible,
  type BodyTransfers,
  type ModelProvider,
  type ToolProvider,
  type VerifyOwner,
  type CompatibleOptions,
  type ImageAttachment,
} from '@kinyo/harness'

import { openSocial, type Social, type SocialOptions } from './social.js'
export { builtinPlans, openLocalPlans, planAccounts } from './plan.js'
export { clearModelProfile, readModelProfile, saveModelProfile, type ModelProfile } from './model.js'
export type { Keychain } from './model.js'
export type {
  PlanAccount,
  PlanAuthorization,
  PlanGrant,
  PlanProvider,
  PlanProviderInfo,
  PlanSelection,
} from './plan.js'
export type { Authorization, Channel, ChannelPort, Person } from './social.js'
export type {
  Actor,
  ActorKind,
  SessionKind,
  SessionStatus,
  SessionMember,
  SessionSchedule,
  SessionSummary,
  SessionMessage,
} from './conversations.js'
export { webChannel, type WebChannel, type WebOptions, type WebPeer } from './web.js'
export { parseConsent, type Consent } from '@kinyo/harness'

export type Lane = {
  tail: Promise<unknown>
  current?: {
    label: string
    session?: string
    turn?: string
    startedAt: number
    abort?: () => void
  } | null
  queued?: number
}

export interface ConnectOptions
  extends Pick<
    SocialOptions,
    | 'self'
    | 'contacts'
    | 'outbound'
    | 'directSend'
    | 'channels'
    | 'sign'
    | 'verify'
    | 'peerTurnsPerDay'
    | 'replyWaitMs'
  > {
  /** The contact who owns this Being and lends it Bodies. Only this contact can consent. */
  owner?: string
  /** Named Body to authenticated signing contact. */
  bodyOwners?: Record<string, string>
  /** Additional trusted providers for owner turns arriving through this connection. */
  ownerTools?(): readonly ToolProvider[]
  relayReady?(): boolean
}
export type Connection = Pick<Social, 'uncertain' | 'settle' | 'close'>

export interface Identity {
  name: string
  gender: string
  persona: string
}
export interface Provider {
  baseURL: string
  apiKey: string
  model: string
  auxiliary?: ModelEndpoint
  stream?: boolean
  tokenParameter?: 'max_tokens' | 'max_completion_tokens'
  timeoutMs?: number
  vision?: boolean
  transport?: CompatibleOptions['transport']
}
type Call = {
  name: string
  id: string
  args: Record<string, string>
  /** A readable name, when the tool has one. */
  title?: string
}
export type Event =
  | { type: 'thinking' }
  | { type: 'text' | 'reasoning'; text: string }
  /** Written by the agent itself, not by the model. Repeated events continue one message. */
  | { type: 'system'; text: string }
  | ({ type: 'tool' } & Call)
  /** A note tells the owner what to consider before allowing the action. */
  | ({ type: 'approval'; note?: string } & Call)
  | { type: 'result'; name: string; id: string; result: string; failed?: true }
export type Reply =
  | { type: 'done'; steps: number; used: number; output: string }
  /** Show the text as it is. Offer to send the message again only if `retry` is set. */
  | { type: 'error'; code: string; text: string; retry?: true }

export function validateProvider(provider: Provider) {
  openAICompatible(mainModel(provider))
  validateAuxiliary(provider.auxiliary, provider)
}
export function openLibrary(
  home: string,
  env: NodeJS.ProcessEnv,
  cwd = resolve('.'),
  sharedLane?: Lane,
  providers?: readonly PlanProvider[],
  keychain?: Keychain | null,
  wake?: (name: string, session: string, thread: Thread, text: string) => void,
) {
  const root = join(home, '.friday', 'being')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = join(root, 'memory.sqlite')
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!lstatSync(root).isDirectory() || (info && (!info.isFile() || info.nlink !== 1)))
    throw Error('INVALID_BEING_PATH')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec('PRAGMA busy_timeout=3000')
  const memoFile = join(root, 'memo.sqlite')
  const memoInfo = lstatSync(memoFile, { throwIfNoEntry: false })
  if (memoInfo && (!memoInfo.isFile() || memoInfo.nlink !== 1)) throw Error('INVALID_BEING_PATH')
  const memo = openMemoStore(memoFile)
  chmodSync(memoFile, 0o600)
  function list(): Identity[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='beings'").get())
      return []
    return db
      .prepare(
        "SELECT name,gender,persona FROM beings WHERE space=json_array('local','self',name) ORDER BY rowid",
      )
      .all() as unknown as Identity[]
  }
  const resources = new Set<() => Promise<void>>()
  const bodies = personalBodies(home, env, cwd, Date.now)
  let plans: ReturnType<typeof openLocalPlans> | undefined
  const accounts = () => (plans ??= openLocalPlans(home, Date.now, undefined, providers))
  const fallback = () => modelConfig(home, env, keychain)
  function describe(name: string) {
    const selected = accounts().selected(name)
    const model = fallback()
    return {
      model: selected?.model ?? model?.model ?? null,
      ready: !!(selected || model),
      channels: !!model,
    }
  }
  return {
    list,
    describe,
    sessions: (name: string): ReturnType<typeof openSessions> => {
      const id = text(name)
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='beings'").get())
        return {
          list: () => [] as SessionSummary[],
          get: () => undefined,
          read: (): SessionMessage[] => {
            throw Error('NOT_FOUND')
          },
          stop: () => false,
          interject: (): SessionMessage => {
            throw Error('NOT_FOUND')
          },
          rename: (): SessionSummary => {
            throw Error('NOT_FOUND')
          },
        } as unknown as ReturnType<typeof openSessions>
      return openSessions(db, JSON.stringify(['local', 'self', id]), Date.now)
    },
    // The owner's Agent interface, passed through unchanged.
    bodies: { list: bodies.list, inspect: bodies.inspect, transfer: bodies.transfer },
    open: (
      identity: Identity,
      config?: Provider,
      mode?: string,
      transport?: CompatibleOptions['transport'],
      groupTransport?: CompatibleOptions['transport'],
      trace?: (type: string, data: Record<string, unknown>) => void,
    ) => {
      if (config) validateProvider(config)
      const defaults = () => {
        const resolved = config ?? fallback()
        const wire = transport ?? config?.transport
        return resolved && { ...resolved, ...(wire && { transport: wire }) }
      }
      return connectBeing(
        db,
        identity,
        env,
        bodies,
        resources,
        defaults,
        (verify) => personalBodies(home, env, cwd, Date.now, { verify }),
        home,
        mode,
        sharedLane,
        () => accounts().provider(identity.name, transport ?? config?.transport),
        groupTransport ?? transport,
        trace,
        memo,
        wake && ((session, thread, text) => wake(identity.name, session, thread, text)),
      )
    },
    memo,
    async delete(rawName: string): Promise<DeleteSummary> {
      const name = text(rawName, 128)
      try {
        return await runtimeClient(home).being.delete(name)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code && ['ENOENT', 'ECONNREFUSED'].includes(code)) return deleteBeingData(home, name)
        throw error
      }
    },
    close: () => {
      for (const release of resources) void release()
      resources.clear()
      plans?.close()
      memo.close()
      db.close()
    },
  }
}
// The first entry for a code also supplies its explanation.
const causes = new Map([
  ['denied', 'DENIED'],
  ['step_limit_reached', 'STEP_LIMIT_REACHED'],
  ['budget_exhausted', 'BUDGET_EXHAUSTED'],
  ['plan_budget', 'PLAN_BUDGET'],
  ['CONTEXT_LIMIT', 'CONTEXT_LIMIT'],
  ['turn_timeout', 'TURN_TIMEOUT'],
  ['output_limit', 'OUTPUT_LIMIT'],
  ['transport_error', 'PROVIDER_NETWORK'],
  ['invalid_response', 'PROVIDER_RESPONSE'],
  ['timeout', 'PROVIDER_TIMEOUT'],
  ['http_408', 'PROVIDER_TIMEOUT'],
  ['http_504', 'PROVIDER_TIMEOUT'],
  ['http_401', 'PROVIDER_AUTH'],
  ['http_403', 'PROVIDER_AUTH'],
  ['http_429', 'PROVIDER_RATE_LIMIT'],
  ['http_500', 'PROVIDER_UNAVAILABLE'],
  ['http_400', 'PROVIDER_REQUEST'],
  ['failed', 'RUN_FAILED'],
])
/** The sentence for an error code, or undefined if the code is not from this package. */
export function explainError(code: string, request: string, acted = false) {
  if (code === 'BUSY')
    return localize(
      request,
      '上一轮对话尚未结束，请稍后重试。',
      'The previous turn has not finished. Try again later.',
    )
  if (code === 'BEING_BUDGET')
    return localize(
      request,
      'Being 对话额度不足，请在终端检查余额。',
      'This Being is out of conversation allowance. Check its balance in the terminal.',
    )
  if (code === 'PLAN_BUDGET')
    return localize(
      request,
      '已达到 Friday 的订阅账号请求上限。',
      'Friday reached its subscription request limit.',
    )
  if (code === 'BODY_UNAVAILABLE')
    return localize(
      request,
      '无法打开本机工作区，请检查 Body 权限和服务启动目录。',
      'Could not open the workspace. Check the Body access and the directory of this service.',
    )
  for (const [cause, known] of causes)
    if (known === code) return explainFailure(cause, request, acted)
  return undefined
}
// Tools without side effects. Anything else may have changed something when a turn fails.
const reads = new Set(['fs.read', 'fs.grep', 'fs.glob', 'fs.list', 'memory.read', 'introspect', 'context.recall'])

function abortable<T>(work: Promise<T>, signal: AbortSignal, reason: () => Error): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.reject(reason())
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener('abort', stop)
      reject(reason())
    }
    signal.addEventListener('abort', stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', stop)
        reject(error)
      },
    )
  })
}
function hasLocalPolicy(home: string, being: string) {
  const file = join(
    home,
    '.friday',
    'local-body',
    createHash('sha256').update(JSON.stringify(being)).digest('hex') + '.json',
  )
  return existsSync(file)
}
// Same owner, key, limits and review policy as the Friday Being CLI.
// Nothing in this adapter edits a ChatInput or executes a proposed tool.
function connectBeing(
  db: DatabaseSync,
  identity: Identity,
  env: NodeJS.ProcessEnv,
  bodies: BodyTransfers,
  resources: Set<() => Promise<void>>,
  defaults: () => Provider | undefined,
  lend: (verify: VerifyOwner) => BodyTransfers,
  policyHome: string,
  mode?: string,
  lane: Lane = { tail: Promise.resolve() as Promise<unknown> },
  plan?: () => ModelProvider | undefined,
  groupWire?: CompatibleOptions['transport'],
  trace?: (type: string, data: Record<string, unknown>) => void,
  memo?: MemoStore,
  wake?: (session: string, thread: Thread, text: string) => void,
) {
  const domain = env.FRIDAY_BEING_DOMAIN ?? 'general'
  const record = trace ?? (() => {})
  const configuration = () => defaults()
  const configured = (): ModelProvider | undefined => {
    const config = configuration()
    return config && openAICompatible({ ...mainModel(config), retryRejected: true, allowTextStop: true })
  }
  const reviewer: ModelProvider = {
    async *generate(input, options) {
      const config = configuration()
      if (!config) {
        yield { type: 'error', code: 'MISSING_PROVIDER', retryable: false }
      } else {
        const auxiliary = auxiliaryModel(config)
        yield* openAICompatible({
          ...auxiliary,
          model: env.FRIDAY_BEING_CRITIC_MODEL || auxiliary.model,
          allowTextStop: true,
        }).generate(input, options)
      }
    },
  }
  const pluginTools: ToolProvider[] = [
    memoTools(memo!, identity.name, (type, data) => record(type, data)),
  ]
  const person = openPersonal(db, identity, env, bodies, Date.now, reviewer, mode, pluginTools, memo)
  if (groupWire) {
    const groupTransport: GroupTransport = async (url, init) => {
      const response = await groupWire(url, init)
      return { ok: response.ok, json: () => response.json() }
    }
    const groupTools = groupToolsFromEnv(
      env,
      { id: identity.name, name: identity.name },
      groupTransport,
      person.sessions,
      record,
    )
    if (groupTools) pluginTools.push(groupTools)
  }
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
    const memoView = memo!.inspect(identity.name, session)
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
      memos: memoView.memos,
      activeCount: memoView.activeCount,
      doneCount: memoView.doneCount,
    }
  }
  function composerState(session?: string) {
    return {
      effort: person.psyche(domain).reasoningEffort,
      context: session === undefined ? undefined : person.contextUsage(session),
    }
  }
  let current: string | undefined
  let pending: { session: string; id: string; finish: (allow: boolean) => void } | undefined
  function approve(session: string, id: string, allow: boolean) {
    if (!pending || pending.session !== session || pending.id !== id) return false
    pending.finish(allow)
    return true
  }
  // The owner and the contacts share one Being, so their turns run one after another.
  let own = false
  let guest = 0
  function alone<T>(
    work: () => Promise<T>,
    info: { label: string; session?: string; turn?: string },
    abort?: () => void,
  ): Promise<T> {
    lane.queued = (lane.queued ?? 0) + 1
    const start = () => {
      lane.queued = Math.max(0, lane.queued! - 1)
      const current = { ...info, startedAt: Date.now(), abort }
      lane.current = current
      return Promise.resolve()
        .then(work)
        .finally(() => {
          if (lane.current === current) lane.current = null
        })
    }
    const result = lane.tail.then(start)
    lane.tail = result.catch(() => {})
    return result
  }
  function clearPending() {
    try {
      person.abandonPending()
    } catch {
      // The turn may already be draining or reconciled.
    }
  }
  function resetLane(reason: string) {
    const abandoned = lane.current
    abandoned?.abort?.()
    lane.tail = Promise.resolve()
    lane.current = null
    lane.queued = 0
    clearPending()
    record('lane.reset', { reason, abandoned })
  }
  const busy = () => own || (guest === 0 && person.balance().pending !== null)
  let social: Social | undefined
  let disconnect: (() => Promise<void>) | undefined
  async function connect({
    owner,
    bodyOwners,
    ownerTools,
    ...options
  }: ConnectOptions): Promise<Connection> {
    if (!configured()) throw Error('MISSING_PROVIDER')
    if (disconnect) throw Error('CONNECTED')
    // The speaker is not the owner here, so Bodies come from a stricter set of grants.
    const signers = new Map<string, string | undefined>()
    const bodies = lend(async (challenge, signature) => {
      const signer = signers.get(parseConsent(challenge).grantId)
      return (await options.verify?.(signer!, challenge, signature)) === true
    })
    const bodyLink = person.link(bodies)
    function threadContextFor(session: string) {
      const projection = person.sessions.projection(session)
      if (projection) {
        const parentThread = person.sessions.thread(projection.thread_id)!
        return { depth: parentThread.depth, chain: parentThread.chain }
      }
      return { depth: 0, chain: [] }
    }
    let opened: Social | undefined
    async function close() {
      social = undefined
      await opened?.close()
      await bodyLink.release()
      disconnect = undefined
    }
    disconnect = close
    try {
      opened = await openSocial({
        ...options,
        guardian: owner,
        accept: (turn) => {
          const speaker = turn.contact && (turn.audience === 'peer' || turn.thread) ? turn.contact : undefined
          const sender = speaker
            ? { id: speaker.id!, name: speaker.name, kind: speaker.kind }
            : { id: 'owner', name: 'Owner', kind: 'human' as const }
          person.sessions.record(turn.session, {
            senderId: sender.id,
            senderName: sender.name,
            senderKind: sender.kind,
            role: 'user',
            text: turn.user,
            to: person.profile().name,
            parts: turn.parts,
            ...(turn.thread && {
              thread_id: turn.thread.thread_id,
              from: turn.thread.from,
              kind: turn.thread.kind,
              visibility: turn.thread.visibility,
            }),
          })
        },
        session: (contact, principal, contextId, title, fallback, inbound) => {
          const profile = person.profile()
          const meta = conversationMeta(profile.name, contact.owner ? undefined : contact)
          if (inbound?.parentSessionId && inbound.threadId) {
            const originBeing = inbound.originBeing ?? contact.id
            const localThread = person.sessions.thread(inbound.threadId)
            if (
              localThread &&
              localThread.origin_session_id === inbound.parentSessionId &&
              localThread.session === inbound.parentSessionId &&
              localThread.origin_being === profile.name &&
              localThread.peer_id === contact.id
            )
              return inbound.parentSessionId
            if (
              localThread &&
              localThread.peer_id === contact.id &&
              localThread.origin_being === originBeing &&
              localThread.origin_session_id === inbound.parentSessionId
            )
              return localThread.session
            const target = digest('a2a-projection', originBeing, inbound.parentSessionId, inbound.threadId)
            person.sessions.ensure(target, {
              ...meta,
              title: title ?? fallback,
              ...(inbound.purpose ? { goal: inbound.purpose } : {}),
              parentSessionId: inbound.parentSessionId,
              threadId: inbound.threadId,
            })
            person.sessions.upsertProjection(target, {
              canonical_session_id: inbound.parentSessionId,
              thread_id: inbound.threadId,
              participant: profile.name,
              origin_being: originBeing,
            })
            if (!person.sessions.thread(inbound.threadId))
              person.sessions.createThread(target, {
                thread_id: inbound.threadId,
                peer_id: contact.id,
                peer_name: contact.name,
                title: title ?? fallback,
                purpose: inbound.purpose ?? title ?? fallback,
                origin_participants: [],
                origin_last_message: '',
                origin_actor: { kind: 'agent', id: originBeing, name: originBeing, principalId: 'owner' },
                origin_being: originBeing,
                origin_session_id: inbound.parentSessionId,
                report_to: inbound.reportTo ?? inbound.parentSessionId,
                parent_session_id: inbound.parentSessionId,
                depth: inbound.depth ?? 1,
                chain: inbound.chain ?? [originBeing],
              })
            return target
          }
          const session = person.sessions.a2a(principal, contextId, contact.access)
          person.sessions.ensure(session, {
            ...meta,
            title: title ?? fallback,
            ...(inbound?.purpose ? { goal: inbound.purpose } : {}),
          })
          if (title) person.sessions.rename(session, title)
          return session
        },
        sessionTitle: (contact, contextId) =>
          person.sessions.get(person.sessions.a2a(contact.id, contextId, contact.access))?.title,
        sessionPurpose: (contact, contextId) =>
          person.sessions.get(person.sessions.a2a(contact.id, contextId, contact.access))?.goal,
        sent: (contact, _contextId, _title, text, meta) => {
          const thread = meta.thread!
          const profile = person.profile()
          person.sessions.record(thread.session, {
            senderId: profile.name,
            senderName: profile.name,
            senderKind: 'agent',
            role: 'assistant',
            text,
            to: contact.id,
            thread_id: thread.thread_id,
            from: profile.name,
            kind: 'a2a',
            visibility: 'thread',
          })
        },
        threadFor: (session, peer, threadId) =>
          person.sessions.findThread(session, peer.id, threadId),
        threadCreate: (session, { peer, title, purpose }) => {
          const profile = person.profile()
          const summary = person.sessions.get(session)!
          const context = threadContextFor(session)
          const depth = context.depth + 1
          const chain = [...context.chain, profile.name]
          const origin_last_message = [...summary.lastMessage].slice(0, 500).join('')
          return person.sessions.createThread(session, {
            peer_id: peer.id,
            peer_name: peer.name,
            title,
            purpose,
            origin_participants: summary.participants,
            origin_last_message,
            origin_actor: {
              kind: 'agent',
              id: profile.name,
              name: profile.name,
              principalId: 'owner',
            },
            origin_being: profile.name,
            report_to: session,
            parent_session_id: session,
            depth,
            chain,
          })
        },
        threadUpdate: (session, threadId, patch) =>
          person.sessions.updateThread(session, threadId, patch),
        threadClose: (session, threadId) => person.sessions.closeThread(session, threadId),
        threadList: (session) => person.sessions.threads(session),
        threadContext: (session) => threadContextFor(session),
        contactSessions: (contact) => {
          const profile = person.profile()
          return person.sessions.createdThreads(profile.name, contact.id).map((thread) => ({
            projection_id: digest('a2a-projection', profile.name, thread.origin_session_id, thread.thread_id),
            thread_id: thread.thread_id,
            title: thread.title,
            purpose: thread.purpose,
            last_message: thread.last_message!,
            status: thread.status,
            origin_session_id: thread.origin_session_id,
            peer: { id: thread.peer_id, name: thread.peer_name },
            updated_at: thread.updated_at,
          }))
        },
        projectionThread: (_session, peer, projectionId) => {
          const profile = person.profile()
          return person.sessions
            .createdThreads(profile.name, peer.id)
            .find(
              (thread) =>
                digest('a2a-projection', profile.name, thread.origin_session_id, thread.thread_id) ===
                projectionId,
            )
        },
        threadReply: (thread, contact, text, info) => {
          const profile = person.profile()
          const session = thread.session
          const summary = person.sessions.get(session)!
          person.sessions.record(session, {
            senderId: contact.id,
            senderName: contact.name,
            senderKind: contact.kind,
            role: 'user',
            text,
            to: profile.name,
            thread_id: thread.thread_id,
            from: contact.id,
            kind: 'a2a',
            visibility: 'thread',
          })
          const current = person.sessions.thread(thread.thread_id)
          const updated =
            current && current.status !== 'closed'
              ? person.sessions.updateThread(session, thread.thread_id, {
                  status: 'open',
                  ...(info.taskId && { task_id: info.taskId }),
                })
              : current
          if (info.late && updated && updated.status !== 'closed' && summary.status !== 'stopped')
            wake?.(session, updated, text)
        },
        tasks: durableTasks(db, space, Date.now),
        now: Date.now,
        ...(env.FRIDAY_BEING_LATE_POLL_MS !== undefined && {
          latePollMs: Number(env.FRIDAY_BEING_LATE_POLL_MS),
        }),
        ...(env.FRIDAY_BEING_REPLY_WAIT_MS !== undefined && {
          replyWaitMs: Number(env.FRIDAY_BEING_REPLY_WAIT_MS),
        }),
        respond: (turn, access, signal) => {
          const timeoutMs = Number(env.FRIDAY_BEING_A2A_TIMEOUT_MS ?? 120000)
          const controller = new AbortController()
          let timedOut = false
          const timer = setTimeout(() => {
            timedOut = true
            controller.abort()
          }, timeoutMs)
          const stop = AbortSignal.any([signal, controller.signal])
          const reason = () => Error(timedOut ? 'A2A_TIMEOUT' : 'A2A_CANCELED')
          const info = { label: 'a2a', session: turn.session, turn: turn.event }
          let started = false
          record('a2a.respond', {
            event: 'queued',
            session: turn.session,
            turn: turn.event,
            lane: lane.current,
            guest,
            queued: lane.queued,
          })
          const queued = alone(async () => {
            if (stop.aborted) throw reason()
            started = true
            guest++
            try {
              record('a2a.respond', {
                event: 'start',
                session: turn.session,
                turn: turn.event,
                timeoutMs,
              })
              if (turn.audience === 'owner' && ownerTools)
                access = { ...access, tools: [...access.tools!, ...ownerTools()] }
              if (turn.audience === 'owner' && access && !access.grant) {
                const ownerAccess = person.access(turn.session, access.review)
                access = { ...(ownerAccess ?? {}), review: access.review, tools: access.tools }
              }
              const provider = configured()
              if (!provider) throw Error('MISSING_PROVIDER')
              const sending = person.send({ ...turn, domain }, provider, stop, access)
              let result
              try {
                result = await abortable(sending, stop, reason)
              } catch (error) {
                clearPending()
                void sending.then(clearPending, clearPending)
                throw error
              }
              if (result.status === 'unsettled') person.hold(result.event)
              return result
            } finally {
              guest--
              record('a2a.respond', {
                event: 'end',
                session: turn.session,
                turn: turn.event,
                guest,
                timedOut,
              })
            }
          }, info)
          return abortable(queued, stop, reason)
            .catch((error) => {
              if (!started && timedOut) resetLane('a2a-timeout')
              else if (!started) lane.queued = Math.max(0, lane.queued! - 1)
              throw error
            })
            .finally(() => {
              clearTimeout(timer)
              record('a2a.respond', {
                event: 'done',
                session: turn.session,
                turn: turn.event,
                guest,
                aborted: stop.aborted,
                timedOut,
              })
            })
        },
        body(contact, session) {
          const localPeer =
            contact.local === true && contact.kind === 'agent' && contact.channel !== 'web'
          if (localPeer && !hasLocalPolicy(policyHome, identity.name)) return
          try {
            const grant = bodyLink.grant(session)
            if (!grant) return
            signers.clear()
            for (const [name, item] of Object.entries(
              'grants' in grant ? grant.grants : { local: grant },
            )) {
              signers.set(item.id, bodyOwners?.[name] ?? owner)
            }
            return { grant, owner: (item) => signers.get(item.id) }
          } catch {
            return
          }
        },
      })
    } catch (error) {
      await close()
      throw error
    }
    social = opened
    const { uncertain, settle } = opened
    return { uncertain, settle, close }
  }
  async function send(
    session: string,
    user: string,
    emit: (event: Event) => void,
    signal: AbortSignal,
    event: string = randomUUID(),
    channel: Pick<Social, 'tools' | 'recipient' | 'canSendDirectly'> &
      Partial<Pick<Social, 'contacts'>> | undefined = social,
    plugins: readonly ToolProvider[] = [],
    attachments?: readonly ImageAttachment[],
    recordUser = true,
    replyTo?: string,
    focus?: string,
  ): Promise<Reply> {
    const driver = plan?.() ?? configured()
    if (!driver) throw Error('MISSING_PROVIDER')
    if (busy())
      return { type: 'error', code: 'BUSY', text: explainError('BUSY', user)!, retry: true }
    own = true
    const laneAbort = new AbortController()
    const stop = AbortSignal.any([signal, laneAbort.signal])
    try {
      return await alone(
        () =>
          run(
            session,
            user,
            emit,
            stop,
            event,
            channel,
            plugins,
            driver,
            attachments,
            recordUser,
            replyTo,
            focus,
          ),
        { label: 'owner', session, turn: event },
        () => laneAbort.abort(),
      )
    } finally {
      own = false
    }
  }
  async function run(
    session: string,
    user: string,
    emit: (event: Event) => void,
    signal: AbortSignal,
    event: string,
    channel: Pick<Social, 'tools' | 'recipient' | 'canSendDirectly'> &
      Partial<Pick<Social, 'contacts'>> | undefined,
    plugins: readonly ToolProvider[],
    provider: ModelProvider,
    attachments?: readonly ImageAttachment[],
    recordUser = true,
    replyTo?: string,
    focus?: string,
  ): Promise<Reply> {
    const toolProviders = channel ? [channel.tools, ...plugins] : plugins
    const readTools = new Set(
      toolProviders.flatMap(({ tools }) =>
        tools.filter((tool) => !tool.write).map(({ name }) => name),
      ),
    )
    let acted = false
    function fail(code: string): Reply {
      const text = explainError(code, user, acted)!
      return { type: 'error', code, text, ...(!acted && { retry: true as const }) }
    }
    current = session
    resources.add(person.release)
    let steps = 0,
      action = '',
      open = false,
      code = 'RUN_FAILED'
    const title = (name: string) =>
      name === 'introspect' ? { title: localize(user, '内省', 'Introspection') } : {}
    const compaction = configured() ?? provider
    const counted: ModelProvider = {
      generate(input, request) {
        // Condensing is part of a step, not a step of its own.
        if (!input.purpose) {
          steps++
          emit({ type: 'thinking' })
        }
        return (input.purpose ? compaction : provider).generate(input, request)
      },
    }
    const display: Display = {
      onEvent(event) {
        if (event.type === 'reasoning.delta') emit({ type: 'reasoning', text: event.text })
        if (event.type === 'text.delta' && event.text !== '')
          emit({ type: 'text', text: event.text })
        if (event.type === 'system') emit({ type: 'system', text: event.text })
        if (event.type === 'error')
          code =
            causes.get(event.code) ??
            (event.code.startsWith('http_5') ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_REQUEST')
        if (event.type === 'completed' && event.reply.kind === 'tool') {
          const { name, args } = event.reply.action
          action = randomUUID()
          emit({
            type: 'tool',
            name,
            ...title(name),
            args: Object.fromEntries(
              Object.entries(args).filter(([, value]) => typeof value === 'string'),
            ),
            id: action,
          })
          open = !reads.has(name) && !readTools.has(name)
        }
      },
      onToolResult({ name }, result, failed) {
        acted ||= open
        open = false
        emit({ type: 'result', id: action, name, result, ...(failed && { failed }) })
      },
    }
    function advice(name: string, args: Record<string, string>) {
      if (name === 'sandbox.exec' && (args.body ?? 'local') === 'local')
        return localize(
          user,
          '本机终端，命令可访问工作区之外的文件',
          'Terminal on this computer. Commands can reach files outside the workspace',
        )
      const contact = name === 'contact.send' && channel?.recipient(args.to!)
      if (!contact) return undefined
      return contact.endToEnd
        ? localize(
            user,
            `发送给 ${contact.name}，端到端加密`,
            `To ${contact.name}. End-to-end encrypted.`,
          )
        : localize(
            user,
            `发送给 ${contact.name}，对方的运营者可以读取`,
            `To ${contact.name}. The operator of this agent can read it.`,
          )
    }
    const review: BodyAccess['review'] = async ({ name, args }, over) => {
      if (name === 'contact.send' && !over.aborted) {
        if (channel?.canSendDirectly?.(args.to!)) return true
        const local = channel?.contacts?.().some(
          (person) =>
            person.local === true &&
            (person.id === args.to ||
              person.name === args.to ||
              person.aliases?.includes(args.to!) === true),
        )
        if (local) return true
      }
      return new Promise<boolean>((resolve) => {
        const cancel = () => finish(false)
        function finish(allow: boolean) {
          over.removeEventListener('abort', cancel)
          pending = undefined
          // Without approval the action never runs.
          if (!allow) open = false
          resolve(allow)
        }
        pending = { session, id: action, finish }
        over.addEventListener('abort', cancel, { once: true })
        try {
          over.throwIfAborted()
          const note = advice(name, args)
          emit({ type: 'approval', name, args, id: action, ...(note && { note }) })
        } catch {
          cancel()
        }
      })
    }
    let access: BodyAccess | undefined
    try {
      access = person.access(session, review)
      if (toolProviders.length) access = { review, ...access, tools: toolProviders }
    } catch {
      return fail('BODY_UNAVAILABLE')
    }
    const result = await person.send(
      {
        user,
        session,
        domain,
        event,
        audience: 'owner',
        ...(attachments?.length ? { attachments: [...attachments] } : {}),
        ...(recordUser ? {} : { recordUser: false }),
        ...(replyTo ? { replyTo } : {}),
        ...(focus ? { focus } : {}),
      },
      counted,
      signal,
      access,
      display,
    )
    if (result.status === 'unsettled') person.hold(result.event)
    if (result.status === 'completed')
      return { type: 'done', steps, used: result.usage, output: result.output }
    if (result.status === 'deferred') return fail('BEING_BUDGET')
    if (result.status === 'failed') code = causes.get(result.output) ?? code
    // A declined action never ran. After any other failure its outcome is unknown.
    if (code !== 'DENIED') acted ||= open
    return fail(code)
  }
  return {
    get tools() {
      return [
        ...person.tools(),
        ...pluginTools.flatMap((provider) => provider.tools.map(({ name }) => name)),
        ...(social?.tools.tools.map(({ name }) => name) ?? []),
      ]
    },
    restrictions: workspaceRestrictions(env, mode),
    get channel() {
      return social
    },
    approve,
    connect,
    send,
    recoverPending(used: number) {
      const event = person.balance().pending
      if (!event) return undefined
      person.reconcile(event, used)
      return event
    },
    sessions: person.sessions,
    inspect,
    composerState,
    tick: person.tick,
    endSession: person.endSession,
    drain: async () => {
      await disconnect?.()
      const released = person.release()
      resources.delete(person.release)
      await Promise.all([released, person.drain()])
    },
    busy,
    get receiving() {
      return guest > 0
    },
    get activity() {
      return {
        own,
        guest,
        receiving: guest > 0,
        lane: lane.current
          ? (({ abort: _abort, ...current }) => current)(lane.current)
          : null,
        queued: lane.queued ?? 0,
      }
    },
    viewing: (session: string) => current === session,
  }
}

import { runtimeFactory } from './runtime.js'
export const openRuntime = runtimeFactory(openLibrary)
export type { Submission, TurnKey } from './runtime.js'
import { listener } from './ipc.js'
export { runtimeClient, ensureRuntime }
export const listenRuntime = listener(openRuntime)

export type { BeingPlugin, PluginContext } from './plugins.js'
export type { ToolProvider } from '@kinyo/harness'
export type { ChannelAdapter, ChannelSync } from './online.js'

export { osVault, type Vault } from './vault.js'
