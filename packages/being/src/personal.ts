import type { DatabaseSync } from 'node:sqlite'
import { LocalBody, localPolicyActive, readLocalPolicy } from 'fridai-sdk/body'
export {
  createLocalPolicy,
  readLocalPolicy,
  saveLocalPolicy,
  type LocalPolicy,
} from 'fridai-sdk/body'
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
  home: string,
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
  let active: { body: LocalBody; grant: BodyGrant; mode: string } | undefined
  function release() {
    if (!active) return
    active.grant.revoke()
    void active.body.close()
    active = undefined
  }
  // The owner may change the saved mode at any time. An ended lease means no Body.
  function lent() {
    if (!shared) return
    const policy = readLocalPolicy(home)
    return localPolicyActive(policy, now()) ? policy : undefined
  }
  function tools() {
    try {
      return lent() ? capabilities : []
    } catch {
      return []
    }
  }
  function access(session: string, review: BodyAccess['review']): BodyAccess | undefined {
    const policy = lent()
    if (!policy) {
      release()
      return
    }
    const saved = JSON.stringify(policy)
    if (active?.grant.session !== session || active.mode !== saved) {
      release()
      // Full trust makes the individual the owner. Otherwise the user lends the Body.
      const principal = policy.relationship === 'private' ? person.principal : 'user'
      const binding = { tenant: scope.tenant, workspace: 'cwd', principal, session }
      const body = new LocalBody({ scope: binding, root, exec })
      const grant = createBodyAuthority(body, binding, now).issue({
        ...policy,
        principal: person.principal,
        session,
        capabilities,
        approval: mode === '--trust' ? 'automatic' : undefined,
      })
      active = { body, grant, mode: saved }
    }
    return { grant: active.grant, review }
  }
  return {
    ...person,
    scope,
    shared,
    lent,
    release,
    access,
    tools: () => [...tools(), 'memory.read', 'memory.remember', 'introspect'],
  }
}
