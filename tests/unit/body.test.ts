import { expect, test, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { Body, BodyRequest } from '@kinyo/harness'
import { createBodyAuthority, openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const scope = { tenant: 'org', owner: 'self', id: 'alice' }
const turn = { event: 'e', user: 'write', session: 's', audience: 'owner' } as const
const action = { name: 'fs.write', args: { path: 'package.json', content: '{}' } }
const write = () => ({ kind: 'tool' as const, action })
function setup(extra: { turnTimeoutMs?: number } = {}) {
  const db = new DatabaseSync(':memory:')
  const options = {
    scope,
    now: () => 1,
    allowance: { interactive: 2048, maintenance: 512 },
    steps: 3,
    ...extra,
  }
  const person = openBeing(db, options)
  const calls: BodyRequest[] = []
  const body: Body = {
    id: 'studio',
    async capabilities() {
      return ['fs.write']
    },
    async *execute(request) {
      calls.push(request)
      yield { type: 'completed', executionId: request.executionId, result: 'written' }
    },
    inspect: vi.fn(),
    cancel: vi.fn(),
  }
  return { person, body, db, calls, options }
}
test('no Body at birth, one explicit loan on an owner turn, no carryover to another turn or maintenance', async () => {
  const { person, body, db, calls } = setup()
  const model = script('ready', write, 'done', 'still here', 'rest')
  await person.send({ ...turn, event: 'first' }, model.provider)
  expect(model.inputs[0]!.tools).not.toContain('fs.write')
  const binding = { tenant: 'org', principal: 'host', workspace: 'desk', session: 'owner' }
  const grant = createBodyAuthority(body, binding, () => 1).issue({
    relationship: 'borrowed',
    principal: person.principal,
    session: 's',
    capabilities: ['fs.write'],
    expiresAt: 10,
  })
  const review = vi.fn(async () => true)
  const result = await person.send(turn, model.provider, undefined, { grant, review })
  expect(result).toMatchObject({ status: 'completed', output: 'done' })
  expect(review).toHaveBeenCalledExactlyOnceWith(action, expect.any(AbortSignal))
  expect(calls).toHaveLength(1)
  await person.send({ ...turn, event: 'next' }, model.provider)
  await person.maintain('sleep', model.provider)
  model.verify()
  for (const index of [3, 4]) {
    expect(model.inputs[index]!.tools).not.toContain('fs.write')
    expect(JSON.stringify(model.inputs[index]!.previous)).not.toContain('done')
  }
  db.close()
})
test('a grant for one Being cannot reach team views, another individual, or a different session', async () => {
  const { person, body, db, options } = setup()
  const bob = openBeing(db, { ...options, scope: { ...scope, id: 'bob' } })
  const grant = createBodyAuthority(body, {
    tenant: 'org',
    principal: person.principal,
    session: 's',
    workspace: 'private',
  }).issue({
    relationship: 'private',
    principal: person.principal,
    session: 's',
    capabilities: ['fs.write'],
  })
  const opts = { grant }
  const m = script(write, 'saved')
  await expect(bob.send(turn, m.provider, undefined, opts)).rejects.toThrow('BODY_SCOPE')
  await expect(
    person.send({ ...turn, session: 'wrong' }, m.provider, undefined, opts),
  ).rejects.toThrow('BODY_SCOPE')
  person.grantTeam(true)
  await expect(
    person.send({ ...turn, audience: 'team' }, m.provider, undefined, opts),
  ).rejects.toThrow('BODY_SCOPE')
  expect(bob.balance().interactive).toBe(2048)
  expect((await person.send(turn, m.provider, undefined, opts)).status).toBe('completed')
  m.verify()
  db.close()
})
test('missing, failed or revoked approvals cannot run an action or leave an open reservation', async () => {
  const { person, body, db, calls } = setup()
  const issue = () =>
    createBodyAuthority(body, {
      tenant: 'org',
      principal: 'host',
      session: 'x',
      workspace: 'desk',
    }).issue({
      relationship: 'shared',
      principal: person.principal,
      session: 's',
      capabilities: ['fs.write'],
    })
  const grant = issue()
  const m = script(write, write, write)
  for (const [n, review] of [
    undefined,
    async () => {
      throw Error('closed')
    },
    async () => {
      grant.revoke()
      return true
    },
  ].entries()) {
    const result = await person.send({ ...turn, event: 'e' + n }, m.provider, undefined, {
      grant,
      review,
    })
    expect(result.status).toBe('failed')
    expect(person.balance().pending).toBeNull()
  }
  expect(calls).toHaveLength(0)
  m.verify()
  db.close()
})
test('cancelling during review stops the write and settles usage', async () => {
  const { person, body, db, calls } = setup()
  const grant = createBodyAuthority(body, {
    tenant: 'org',
    principal: 'host',
    session: 'x',
    workspace: 'desk',
  }).issue({
    relationship: 'shared',
    principal: person.principal,
    session: 's',
    capabilities: ['fs.write'],
  })
  const abort = new AbortController()
  const m = script(write)
  const result = await person.send(turn, m.provider, abort.signal, {
    grant,
    review: async () => {
      abort.abort()
      return true
    },
  })
  expect(result.status).toBe('cancelled')
  expect(person.balance().pending).toBeNull()
  expect(calls).toHaveLength(0)
  m.verify()
  db.close()
})
test('the time limit ends a review that ignores it and runs nothing', async () => {
  const { person, body, db, calls } = setup({ turnTimeoutMs: 20 })
  const grant = createBodyAuthority(body, {
    tenant: 'org',
    principal: 'host',
    session: 'x',
    workspace: 'desk',
  }).issue({
    relationship: 'shared',
    principal: person.principal,
    session: 's',
    capabilities: ['fs.write'],
  })
  const m = script(write)
  const review = vi.fn((_: unknown, _over: AbortSignal) => new Promise<boolean>(() => {}))
  const result = await person.send(turn, m.provider, undefined, { grant, review })
  expect(result.status).toBe('cancelled')
  expect(review.mock.calls[0]![1].aborted).toBe(true)
  expect(person.balance().pending).toBeNull()
  expect(calls).toHaveLength(0)
  db.close()
})
