import type { DatabaseSync } from 'node:sqlite'
import { LocalBody } from 'fridai-sdk/body'
import {
  createBodyAuthority,
  type BodyGrant,
  type BodyCapability,
  type ModelProvider,
} from 'fridai-sdk'
import { openBeing, type BodyAccess, type Identity } from './index.js'
import { DEFAULT_INTERACTIVE_ALLOWANCE } from './store.js'

// One policy for trusted personal hosts. Opening an identity for inspection
// never opens a workspace. The caller chooses the directory outside the turn.
export function openPersonal(
  db: DatabaseSync,
  identity: Identity,
  env: NodeJS.ProcessEnv,
  root: string,
  now: () => number,
  reviewer?: ModelProvider,
  mode?: string,
) {
  const scope = { tenant: 'local', owner: 'self', id: identity.name }
  const person = openBeing(db, {
    scope,
    identity,
    now,
    timeZone: env.FRIDAY_BEING_TIMEZONE,
    maxOutput: 2048,
    steps: 100,
    allowance: { interactive: DEFAULT_INTERACTIVE_ALLOWANCE },
    learnFromOwner: true,
    critic: { provider: reviewer, dailyTokens: Number(env.FRIDAY_BEING_CRITIC_TOKENS ?? 8192) },
  })
  const shared = mode !== '--no-body' && env.FRIDAY_BEING_BODY !== 'none'
  const exec = (env.FRIDAY_LOCAL_EXEC ?? '1') === '1'
  const capabilities: BodyCapability[] = ['fs.write', 'fs.read']
  if (exec) capabilities.push('sandbox.exec')
  let active: { body: LocalBody; grant: BodyGrant } | undefined
  function release() {
    if (!active) return
    active.grant.revoke()
    void active.body.close()
    active = undefined
  }
  function access(session: string, review: BodyAccess['review']): BodyAccess | undefined {
    if (!shared) return
    if (active?.grant.session !== session) {
      release()
      const binding = { tenant: scope.tenant, workspace: 'cwd', principal: 'user', session }
      const body = new LocalBody({ scope: binding, root, exec })
      const grant = createBodyAuthority(body, binding).issue({
        relationship: 'shared',
        principal: person.principal,
        session,
        capabilities,
        approval: mode === '--trust' ? 'automatic' : 'sensitive',
      })
      active = { body, grant }
    }
    return { grant: active.grant, review }
  }
  return {
    ...person,
    scope,
    shared,
    release,
    access,
    tools: [...(shared ? capabilities : []), 'memory.read', 'memory.remember', 'introspect'],
  }
}
