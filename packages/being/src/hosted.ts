import {
  createFridaySession,
  type AgentOptions,
  type CompatibleOptions,
  type ImageAttachment,
} from '@kinyo/harness'
import { selfObservation, project, type Psyche, type Strategy } from './psyche.js'

export type HostedObservation = {
  finished: number
  cost?: number
  rested?: boolean
  outcome: 'delivered' | 'interrupted' | 'stopped'
  strategy: Strategy
}
export interface BeingJournal {
  read(): readonly HostedObservation[]
  append(row: HostedObservation): void
  now(): number
}
function transient(): BeingJournal {
  const history: HostedObservation[] = []
  return {
    now: Date.now,
    read: () => history,
    append(row) {
      history.push(row)
      if (history.length > 128) history.shift()
    },
  }
}

// Hosts own transcript encryption, profile edits and per-turn spending limits.
// Supply delivery observations only. Never turn a successful delivery into a quality rating.
export function snapshot(host: Pick<BeingJournal, 'read' | 'now'>) {
  const rows = host
    .read()
    .slice(-128)
    .map((row) => ({
      ...row,
      domain: 'chat',
      source: null,
      cost: row.cost ?? null,
      rested: Number(row.rested === true),
      rating: 0,
      confidence: 0,
      rated: 0,
      social: 0,
      knowledge: 0,
      surprise: 0,
    }))
  return project(rows, 'chat', host.now(), 0, 0, {}, { morning: 0, disappointment: 0 })
}
function select(facts: readonly string[], user: string) {
  const words = user.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []
  const exact = facts.filter((f) => words.some((w) => f.toLowerCase().includes(w)))
  const count = 24
  return [...new Set([...exact, ...facts])].slice(0, Math.max(count, exact.length))
}
export function createBeingSession(options: AgentOptions, host: BeingJournal = transient()) {
  let busy = false
  let state: Psyche
  let selected: string[]
  const core = createFridaySession({
    ...options,
    reasoningEffort: () => state.reasoningEffort,
    grants: [...(options.grants ?? []), 'introspect'],
    contextProviders: [
      ...(options.contextProviders ?? []),
      {
        name: 'being.recall',
        version: '1',
        provide: () =>
          selected.length
            ? [{ id: 'facts', content: JSON.stringify(selected), required: true }]
            : [],
      },
    ],
    toolProviders: [
      ...(options.toolProviders ?? []),
      {
        name: 'being.self',
        version: '1',
        tools: [selfObservation(() => state)],
      },
    ],
  })
  return {
    async send(
      user: string,
      review?: Parameters<typeof core.send>[1],
      facts: readonly string[] = [],
      images?: readonly ImageAttachment[],
    ) {
      if (busy) throw Error('BUSY')
      busy = true
      try {
        state = snapshot(host)
        selected = select(facts, user)
        const result = await core.send(user, review, images)
        const outcome =
          result.status === 'completed'
            ? 'delivered'
            : result.output === 'denied'
              ? 'stopped'
              : 'interrupted'
        host.append({ outcome, finished: host.now(), strategy: state.strategy })
        return result
      } finally {
        busy = false
      }
    },
  }
}

// Keep optional extraction isolated from the acting model's tools and conversation.
export function extractMemory(
  { baseURL, apiKey, model, timeoutMs, transport }: CompatibleOptions,
  projectRules: string,
  statement: string,
) {
  return createFridaySession({
    baseURL,
    apiKey,
    model,
    timeoutMs,
    transport,
    limits: { steps: 1, retries: 0, reserve: 256, tokens: 256, context: 4096 },
    prompt: { projectRules },
  }).send(statement)
}
