import type { DatabaseSync } from 'node:sqlite'
import { createFriday, type ModelProvider, type Plugin, type State } from 'fridai-sdk'
import {
  initialize,
  digest,
  text,
  type OwnerScope,
  type Identity,
  type Observation,
  type Note,
} from './store.js'
import { ledger, type Allowance, type Activity } from './ledger.js'
import { memory, type View } from './memory.js'
export type { Identity, Observation, Note, OwnerScope, Allowance, View }

export interface Options {
  scope: OwnerScope
  identity?: Identity
  now: () => number
  allowance?: Allowance
  teamNotes?: readonly Note[]
  maxOutput?: number
  learnFromOwner?: boolean
}
export interface Turn extends View {
  user: string
  event: string
}

export type Outcome =
  | { status: 'deferred'; reason: 'budget' }
  | { status: 'unsettled'; event: string }
  | { status: 'cancelled' | 'invalidated'; usage: number }
  | { status: State['status']; output: string; usage: number }

const active = new Set<{ database: DatabaseSync | string; key: string }>()
const steps = 3

export function openBeing(
  db: DatabaseSync,
  { scope, identity, now, allowance, teamNotes, learnFromOwner, maxOutput: reserve = 64 }: Options,
) {
  if (!Number.isSafeInteger(reserve * steps) || !Number.isSafeInteger(reserve) || reserve < 1)
    throw Error('INVALID_BUDGET')
  const store = initialize(db, scope, identity)
  const lock = { database: db.location() ?? db, key: store.key }
  const graph = memory(store, teamNotes)
  const recent: { view: string; pairs: { user: string; assistant: string }[] } = {
    view: '',
    pairs: [],
  }
  const account = ledger(db, store.key, allowance)
  async function act(
    { session, audience, user, event }: Turn,
    provider: ModelProvider,
    activity: Activity,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    if (signal?.aborted) return { status: 'cancelled', usage: 0 } as const
    if (audience !== 'owner' && audience !== 'team') throw Error('INVALID_VIEW')
    text(user, 4096)
    text(session)
    const view = { session, audience }
    const profile = store.profile()
    if (audience === 'team' && !profile.team) throw Error('TEAM_DENIED')
    const windowKey = () =>
      digest(session, audience, profile.policy, audience === 'owner' ? profile.revision : 0)
    const previous = activity === 'interactive' && recent.view === windowKey() ? recent.pairs : []
    let outstanding = false
    let usage = 0
    function stale() {
      const current = store.profile()
      return (
        profile.policy !== current.policy ||
        (audience === 'owner' && profile.revision !== current.revision)
      )
    }
    const individual = digest(store.key)
    const learn = learnFromOwner === true && audience === 'owner' && activity === 'interactive'
    const plugin: Plugin = {
      name: 'being.memory',
      version: '1',
      setup() {
        return {
          contextProviders: [
            {
              name: 'memory',
              version: '1',
              provide: () => [
                {
                  id: 'directory',
                  content: JSON.stringify(graph.directory(view, user)),
                  required: true,
                },
              ],
            },
          ],
          toolProviders: [
            {
              name: 'memory',
              version: '1',
              tools: [
                {
                  name: 'memory.read',
                  description: 'Look up evidence by ref in the current directory.',
                  fields: ['ref'],
                  write: false,
                  approval: false,
                  execute({ ref }) {
                    return JSON.stringify(graph.recall(view, user, ref!))
                  },
                },
                {
                  name: 'memory.remember',
                  description:
                    'Save one durable preference or fact from this conversation as an unverified private claim.',
                  fields: ['label', 'detail'],
                  write: true,
                  approval: true,
                  execute({ label, detail }, { operationId }) {
                    const at = now()
                    if (stale()) throw Error('STALE_VIEW')
                    profile.revision = store.record(
                      {
                        event: operationId,
                        id: operationId,
                        source: operationId,
                        label: label!,
                        detail: detail!,
                        expected: 0,
                        status: 'claim',
                      },
                      at,
                    )
                    return 'Saved as a private claim.'
                  },
                },
              ],
            },
          ],
        }
      },
    }
    const run = createFriday({
      onModelStart() {
        if (stale()) throw Error('STALE_VIEW')
        outstanding = true
      },
      onEvent(e) {
        if (
          e.type === 'completed' &&
          Number.isSafeInteger(e.usage) &&
          e.usage >= 0 &&
          e.usage <= reserve
        ) {
          outstanding = false
          usage += e.usage
        }
      },
      provider,
      previous,
      plugins: [plugin],
      grants: learn ? ['memory.read', 'memory.remember'] : ['memory.read'],
      scope: { tenant: 'local', workspace: individual, principal: individual, session, run: event },
      prompt: {
        identity: {
          name: profile.name,
          gender: audience === 'owner' ? profile.gender : '',
          persona: audience === 'owner' ? profile.persona : '',
        },
      },
      limits: { steps, reserve, tokens: steps * reserve, context: 24576 },
    })
    if (!account.reserve(event, activity, steps * reserve))
      return { status: 'deferred', reason: 'budget' } as const
    active.add(lock)
    const stop = () => run.cancel()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      let state = await run.run(user)
      while (state.approval) {
        const action = state.approval
        let allow = learn && action.name === 'memory.remember' && !stale()
        try {
          text(action.args.label!)
          text(action.args.detail!, 4096)
        } catch {
          allow = false
        }
        const review = allow ? run.approve : run.deny
        state = await review('tool-' + state.step, action)
      }
      if (outstanding) return { status: 'unsettled', event } as const
      account.settle(event, usage)
      if (stale()) return { status: 'invalidated', usage } as const
      if (activity === 'interactive' && state.status === 'completed') {
        recent.view = windowKey()
        recent.pairs = [...previous, { user, assistant: state.output }].slice(-4)
      }
      return { status: state.status, output: state.output, usage }
    } finally {
      active.delete(lock)
      signal?.removeEventListener('abort', stop)
    }
  }
  return {
    profile: store.profile,
    grantTeam: store.grant,
    record: (input: Observation) => store.record(input, now()),
    forget: store.forget,
    ...graph,
    balance: account.balance,
    fund: account.fund,
    reconcile(event: string, used: number) {
      for (const item of active)
        if (item.database === lock.database && item.key === lock.key) throw Error('RUN_ACTIVE')
      account.settle(event, used)
    },
    send: (turn: Turn, provider: ModelProvider, signal?: AbortSignal) =>
      act(turn, provider, 'interactive', signal),
    maintain: (event: string, provider: ModelProvider) =>
      act(
        {
          event,
          session: 'maintenance',
          audience: 'owner',
          user: 'Review the memory directory for unresolved evidence. Suggest follow-up only.',
        },
        provider,
        'maintenance',
      ),
  }
}
