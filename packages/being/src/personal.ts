import { sessionTools } from './sessions.js'
import type { DatabaseSync } from 'node:sqlite'
import {
  bodyTransfers,
  type BodyTransfers,
  type ConsentOptions,
  type ModelProvider,
  type ToolProvider,
} from '@kinyo/harness'
import { UNLIMITED_STEPS, openBeing, type BodyAccess, type Identity } from './index.js'
import type { MemoStore } from './memo.js'
import { DEFAULT_INTERACTIVE_ALLOWANCE } from './store.js'

export function workspaceRestrictions(env: NodeJS.ProcessEnv, mode?: string) {
  return {
    localExec: (env.FRIDAY_LOCAL_EXEC ?? '1') === '1',
    criticTokens:
      env.FRIDAY_BEING_CRITIC_TOKENS === undefined
        ? undefined
        : Number(env.FRIDAY_BEING_CRITIC_TOKENS),
    mode:
      env.FRIDAY_BEING_BODY === 'none'
        ? ('--no-body' as const)
        : (mode as '--trust' | '--no-body' | undefined),
  }
}

// Harness owns the transfer of every Body. Being only supplies this host's settings.
export function personalBodies(
  home: string,
  env: NodeJS.ProcessEnv,
  root: string,
  now: () => number,
  consent?: ConsentOptions,
) {
  return bodyTransfers({
    home,
    root,
    env,
    now,
    consent,
    exec: (env.FRIDAY_LOCAL_EXEC ?? '1') === '1',
    enabled: env.FRIDAY_BEING_BODY !== 'none',
  })
}

// One policy for trusted personal hosts. Opening an identity for inspection
// never opens a workspace. The caller chooses the directory outside the turn.
export function openPersonal(
  db: DatabaseSync,
  identity: Identity,
  env: NodeJS.ProcessEnv,
  bodies: BodyTransfers,
  now: () => number,
  reviewer?: ModelProvider,
  mode?: string,
  tools?: readonly ToolProvider[],
  memo?: MemoStore,
) {
  const scope = { tenant: 'local', owner: 'self', id: identity.name }
  const person = openBeing(db, {
    scope,
    identity,
    now,
    timeZone: env.FRIDAY_BEING_TIMEZONE,
    maxOutput: 2048,
    steps: UNLIMITED_STEPS,
    // A model with a smaller window needs a smaller value.
    context: Number(env.FRIDAY_BEING_CONTEXT ?? 96000),
    allowance: { interactive: DEFAULT_INTERACTIVE_ALLOWANCE },
    learnFromOwner: true,
    critic: { provider: reviewer, dailyTokens: Number(env.FRIDAY_BEING_CRITIC_TOKENS ?? 8192) },
    tools,
    memo,
  })
  const recipient = { tenant: scope.tenant, workspace: 'cwd', principal: person.principal }
  const body =
    mode === '--no-body' ? undefined : bodies.connect(identity.name, recipient, mode === '--trust')
  return {
    ...person,
    scope,
    // Undefined when the host opted out, empty when the owner lent nothing.
    lent: () => (env.FRIDAY_BEING_BODY === 'none' ? undefined : body?.active()),
    release: async () => body?.release(),
    link: (source: BodyTransfers) => source.connect(identity.name, recipient),
    access(session: string, review: BodyAccess['review']): BodyAccess | undefined {
      const grant = body?.grant(session)
      return grant && { grant, review }
    },
    tools: () => [
      ...(body?.capabilities() ?? []),
      'memory.read',
      'memory.remember',
      'introspect',
      ...sessionTools,
    ],
  }
}
