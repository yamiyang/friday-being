import { teamNotes } from '../team.js'
import { test, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { openBeing } from '../../packages/being/src/index.js'
import { script, directory, read } from '../script.js'

const scope = { tenant: 'acme', owner: 'yami', id: 'a' }
const identity = { name: 'Alice', gender: 'female', persona: 'confidential role' }
const options = {
  identity,
  scope,
  teamNotes,
  now: () => 42,
  allowance: { interactive: 1000 },
  steps: 3,
}
const turn = { event: 'q1', audience: 'owner', session: 'first', user: 'receipt' } as const
const note = {
  id: 'incident',
  event: 'e',
  source: 'op1',
  expected: 0,
  label: 'receipt',
  detail: 'lost response',
  status: 'uncertain' as const,
}
test('the acting model sees the identity and index, requests evidence through Friday Harness and pays once', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.record(note)
  const m = script(read, 'verified lookup')
  const result = await a.send(turn, m.provider)
  expect(result).toMatchObject({ status: 'completed', output: 'verified lookup', usage: 8 })
  m.verify()
  const [first, last] = m.inputs
  expect(first!.system).toContain('Alice')
  expect(first!.system).not.toContain(note.detail)
  expect(first!.context).not.toContain(note.detail)
  expect(directory(first!)[0]).toMatchObject({ label: 'receipt', status: 'uncertain' })
  expect(first!.definitions.map((t) => t.name)).toEqual([
    'memory.read',
    'introspect',
    'session.list',
    'session.read',
    'session.members',
  ])
  expect(last!.history[0]?.result).toContain(note.detail)
  expect(a.balance().interactive).toBe(992)
  await expect(a.send(turn, m.provider)).rejects.toThrow('DUPLICATE_EVENT')
  m.verify()
  db.close()
})
test('zero maintenance or interactive allowance starts no model and a funded review stays read only', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const idle = script()
  expect(await a.maintain('sleep', idle.provider)).toEqual({ status: 'deferred', reason: 'budget' })
  const b = openBeing(db, {
    ...options,
    scope: { ...scope, id: 'b' },
    allowance: { maintenance: 200 },
  })
  expect(await b.send(turn, idle.provider)).toEqual({ status: 'deferred', reason: 'budget' })
  idle.verify()
  const m = script('review')
  expect(await b.maintain('sleep', m.provider)).toMatchObject({
    status: 'completed',
    output: 'review',
  })
  expect(b.balance()).toEqual({ interactive: 0, maintenance: 196, pending: null })
  m.verify()
  db.close()
})
test('team requests fail closed and a changed audience never carries private details or persona', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.record(note)
  const group = { ...turn, audience: 'team' as const }
  const m = script(read, 'shared answer')
  await expect(a.send(group, m.provider)).rejects.toThrow('TEAM_DENIED')
  a.grantTeam(true)
  const result = await a.send(group, m.provider)
  expect(result).toMatchObject({ status: 'completed' })
  m.verify()
  expect(JSON.stringify(m.inputs)).not.toContain('confidential role')
  expect(JSON.stringify(m.inputs)).not.toContain('lost response')
  expect(m.inputs[1]?.history[0]?.result).toContain('original operation')
  db.close()
})

test('grant changes and forgetting during inference suppress the outdated response and further dispatches', async () => {
  for (const audience of ['owner', 'team'] as const) {
    const db = new DatabaseSync(':memory:')
    const a = openBeing(db, options)
    a.record(note)
    a.grantTeam(true)
    const m = script((input) => {
      if (audience === 'owner') {
        a.forget(note.id, 1)
        return { kind: 'text', text: 'stale data' }
      }
      a.grantTeam(false)
      return read(input)
    })
    const result = await a.send({ ...turn, audience }, m.provider)
    expect(result).toEqual({ status: 'invalidated', usage: 4 })
    expect(a.balance().interactive).toBe(996)
    m.verify()
    db.close()
  }
})
test('a revoked team view is checked again before the first model request', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.grantTeam(true)
  const m = script()
  const result = a.send({ ...turn, audience: 'team' }, m.provider)
  a.grantTeam(false)
  expect(await result).toEqual({ status: 'invalidated', usage: 0 })
  m.verify()
  expect(a.balance().interactive).toBe(1000)
  db.close()
})
test('unknown or malformed usage holds the entire reservation until owner reconciliation', async () => {
  for (const bad of [false, true]) {
    const db = new DatabaseSync(':memory:')
    const a = openBeing(db, options)
    const result = await a.send(turn, {
      async *generate() {
        if (bad) yield { type: 'completed', usage: 65, reply: { kind: 'text', text: 'invalid' } }
        else yield { type: 'error', code: 'timeout', retryable: true }
      },
    })
    expect(result).toEqual({ status: 'unsettled', event: 'q1' })
    expect(a.balance()).toEqual({ interactive: 808, maintenance: 0, pending: 'q1' })
    const reopened = openBeing(db, options)
    const idle = script()
    await expect(reopened.send({ ...turn, event: 'q2' }, idle.provider)).rejects.toThrow(
      'PENDING_RUN',
    )
    idle.verify()
    reopened.reconcile('q1', 10)
    expect(reopened.balance().interactive).toBe(990)
    db.close()
  }
})
test('cancellation before dispatch costs nothing, cancellation during inference leaves usage unresolved', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const abort = new AbortController()
  const idle = script()
  expect(await a.send(turn, idle.provider, AbortSignal.abort())).toEqual({
    status: 'cancelled',
    usage: 0,
  })
  idle.verify()
  const m = script((_, signal) => {
    abort.abort()
    expect(signal.aborted).toBe(true)
    return { kind: 'text', text: 'late' }
  })
  expect(await a.send({ ...turn, event: 'other' }, m.provider, abort.signal)).toEqual({
    status: 'unsettled',
    event: 'other',
  })
  m.verify()
  db.close()
})
test('there is no model fallback for malformed requests', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const idle = script()
  await expect(a.send({ ...turn, audience: 'external' as never }, idle.provider)).rejects.toThrow(
    'INVALID_VIEW',
  )
  idle.verify()
  db.close()
})

const remember = {
  kind: 'tool',
  action: { name: 'memory.remember', args: { label: 'preference', detail: 'likes green' } },
} as const
test('opted-in private learning stores a claim once and refreshes the next inference without another extraction call', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, { ...options, learnFromOwner: true })
  const m = script(() => remember, 'noted')
  const result = await a.send(turn, m.provider)
  expect(result).toMatchObject({ status: 'completed', usage: 8 })
  m.verify()
  expect(m.inputs[0]?.definitions.map((t) => t.name)).toContain('memory.remember')
  expect(directory(m.inputs[1]!)).toMatchObject([{ label: 'preference', status: 'claim' }])
  const b = openBeing(db, options)
  const ref = b.directory(turn, '')[0]!.ref
  expect(b.recall(turn, '', ref)).toMatchObject({ detail: 'likes green', status: 'claim', at: 42 })
  expect(b.profile().revision).toBe(1)
  db.close()
})
test('owner learning cannot be enabled by a team message or a maintenance suggestion', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, {
    ...options,
    learnFromOwner: true,
    allowance: { interactive: 1000, maintenance: 1000 },
  })
  a.grantTeam(true)
  const m = script(
    () => remember,
    'maintenance answer',
    () => remember,
    'team answer',
  )
  expect(await a.maintain('sleep', m.provider)).toMatchObject({
    status: 'completed',
    output: 'maintenance answer',
  })
  expect(await a.send({ ...turn, audience: 'team' }, m.provider)).toMatchObject({
    status: 'completed',
    output: 'team answer',
  })
  expect(JSON.parse(m.inputs[1]!.history[0]!.result).error.code).toBe('UNKNOWN_TOOL')
  expect(JSON.parse(m.inputs[3]!.history[0]!.result).error.code).toBe('UNKNOWN_TOOL')
  expect(a.profile().revision).toBe(0)
  m.verify()
  db.close()
})
test('reports malformed claims before writing and invalidates proposals based on a forgotten view', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, { ...options, learnFromOwner: true })
  a.record(note)
  const m = script(
    () => ({ ...remember, action: { ...remember.action, args: { label: '', detail: 'x' } } }),
    'cannot save',
    () => {
      a.forget(note.id, 1)
      return remember
    },
  )
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'completed', usage: 8 })
  expect(JSON.parse(m.inputs[1]!.history[0]!.result).error.code).toBe('INVALID_ARGUMENTS')
  expect(a.directory(turn, '')).toHaveLength(1)
  expect(await a.send({ ...turn, event: 'q2' }, m.provider)).toMatchObject({
    status: 'invalidated',
  })
  m.verify()
  expect(a.directory(turn, '')).toEqual([])
  db.close()
})
test('a new owner edit at dispatch wins over an already approved proposal', async () => {
  const db = new DatabaseSync(':memory:')
  let dispatch = false
  const a = openBeing(db, {
    ...options,
    learnFromOwner: true,
    now: () => {
      if (dispatch) {
        dispatch = false
        openBeing(db, options).record(note)
      }
      return 1
    },
  })
  const m = script(() => {
    dispatch = true
    return remember
  })
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'invalidated' })
  expect(a.profile().revision).toBe(1)
  m.verify()
  db.close()
})
test('a remembered claim can be inspected and forgotten from its authorized handle', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, { ...options, learnFromOwner: true })
  const m = script(() => remember, 'yes')
  await a.send(turn, m.provider)
  const entry = a.directory(turn, '')[0]
  expect(entry?.status).toBe('claim')
  const { id, revision } = a.recall(turn, '', entry!.ref)
  a.forget(id, revision)
  expect(a.directory(turn, '')).toEqual([])
  m.verify()
  db.close()
})
test('a second handle cannot settle an ongoing inference or free its reservation', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const b = openBeing(db, options)
  const m = script(() => {
    expect(() => b.reconcile(turn.event, 0)).toThrow('RUN_ACTIVE')
    expect(() => b.hold(turn.event)).toThrow('RUN_ACTIVE')
    return { kind: 'text', text: 'ok' }
  })
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'completed' })
  m.verify()
  db.close()
})
test('activity in one scope leaves other individuals free to reconcile', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const b = openBeing(db, { ...options, scope: { ...scope, id: 'bob' } })
  const cdb = new DatabaseSync(':memory:')
  const c = openBeing(cdb, options)
  const m = script(() => {
    for (const other of [b, c])
      expect(() => other.reconcile(turn.event, 0)).toThrow('INVALID_SETTLEMENT')
    return { kind: 'text', text: 'ok' }
  })
  await a.send(turn, m.provider)
  m.verify()
  cdb.close()
  db.close()
})
test('recent conversation stays within a session, audience and current memory revision', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.grantTeam(true)
  a.record(note)
  const m = script('first', 'second', 'other', 'team', 'after')
  await a.send(turn, m.provider)
  await a.send({ ...turn, event: 'q2' }, m.provider)
  await a.send({ ...turn, event: 'q3', session: 'separate' }, m.provider)
  await a.send({ ...turn, event: 'q4', audience: 'team' }, m.provider)
  a.forget(note.id, 1)
  await a.send({ ...turn, event: 'q5' }, m.provider)
  m.verify()
  expect(m.inputs[1]?.previous).toEqual([{ user: turn.user, assistant: 'first' }])
  for (const request of m.inputs.slice(2)) expect(request.previous).toEqual([])
  db.close()
})

test('a session invalid for the directory cannot consume the delivery key or start inference', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const m = script('ok')
  await expect(a.send({ ...turn, session: 's'.repeat(129) }, m.provider)).rejects.toThrow(
    'INVALID_INPUT',
  )
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'completed' })
  m.verify()
  db.close()
})
test('a stale private claim is not fed back into a later request after a second handle forgets its source', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  const other = openBeing(db, options)
  a.record(note)
  const m = script('contains private data', 'new answer')
  await a.send(turn, m.provider)
  other.forget(note.id, 1)
  await a.send({ ...turn, event: 'new' }, m.provider)
  m.verify()
  expect(m.inputs[1]!.previous).toEqual([])
  expect(directory(m.inputs[1]!)).toEqual([])
  db.close()
})

test('a personal chat can raise the completion limit above 64 and add interactive funds without reopening maintenance', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, { ...options, maxOutput: 2048 })
  const m = script('reply')
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'deferred' })
  a.fund(6000)
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'completed' })
  expect(m.inputs[0]!.maxOutput).toBe(2048)
  expect(a.balance()).toEqual({ interactive: 6996, maintenance: 0, pending: null })
  for (const n of [0, -1, NaN, Number.MAX_SAFE_INTEGER])
    expect(() => a.fund(n)).toThrow('INVALID_BUDGET')
  for (const maxOutput of [0, -1, NaN, Number.MAX_SAFE_INTEGER])
    expect(() => openBeing(db, { ...options, maxOutput })).toThrow('INVALID_BUDGET')
  for (const steps of [0, -1, NaN, Infinity])
    expect(() => openBeing(db, { ...options, steps })).toThrow('INVALID_BUDGET')
  m.verify()
  db.close()
})

const lookup = (ref: string) => () => ({
  kind: 'tool' as const,
  action: { name: 'memory.read', args: { ref } },
})
test('a directory lookup returns scoped headers, a valid read and a final model step', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.record(note)
  const m = script(lookup('memory:directory'), read, 'answer')
  expect(await a.send(turn, m.provider)).toMatchObject({
    status: 'completed',
    output: 'answer',
    usage: 12,
  })
  m.verify()
  const index = JSON.parse(m.inputs[1]!.history[0]!.result)
  expect(index.status).toBe('directory')
  expect(index.entries).toEqual([{ label: note.label, ref: directory(m.inputs[0]!)[0]!.ref }])
  expect(JSON.stringify(index)).not.toContain(note.detail)
  expect(m.inputs[1]!.tools).toContain('memory.read')
  expect(m.inputs[2]!.history[1]!.result).toContain(note.detail)
  expect(m.inputs[2]!.tools).toContain('memory.read')
  expect(a.balance().interactive).toBe(988)
  db.close()
})
test('foreign, invented and expired refs have the same recoverable result without disclosing the target', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.record(note)
  const ref = a.directory({ ...turn, session: 'elsewhere' }, '')[0]!.ref
  const old = a.directory(turn, '')[0]!.ref
  a.forget(note.id, 1)
  const responses = []
  for (const [i, handle] of [ref, 'fake', old].entries()) {
    const m = script(lookup(handle), 'unknown')
    expect(await a.send({ ...turn, event: 'm' + i }, m.provider)).toMatchObject({
      status: 'completed',
      usage: 8,
    })
    m.verify()
    const body = m.inputs[1]!.history[0]!.result
    expect(JSON.parse(body).error.code).toBe('UNAVAILABLE')
    expect(body).not.toContain(handle)
    expect(body).not.toContain(note.detail)
    responses.push(body)
  }
  expect(new Set(responses).size).toBe(1)
  db.close()
})
test('team directory requests never list private entries', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  a.record(note)
  a.grantTeam(true)
  const m = script(lookup('memory:directory'), 'ok')
  await a.send({ ...turn, audience: 'team' }, m.provider)
  m.verify()
  expect(
    JSON.parse(m.inputs[1]!.history[0]!.result).entries.map((e: { label: string }) => e.label),
  ).toEqual(teamNotes.map((n) => n.label))
  db.close()
})

test('Being limits the Agent through public limits and receives step_limit_reached', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, options)
  let calls = 0
  const result = await a.send(turn, {
    async *generate() {
      calls++
      yield {
        type: 'completed',
        usage: 1,
        reply: { kind: 'tool', action: { name: 'memory.read', args: { ref: 'memory:directory' } } },
      }
    },
  })
  expect(result).toMatchObject({ status: 'failed', output: 'step_limit_reached', usage: 3 })
  expect(calls).toBe(3)
  db.close()
})
test('Being honors an explicit three hundred step limit through the public Agent limits', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, {
    scope,
    identity,
    now: () => 42,
    allowance: { interactive: 19200 },
    steps: 300,
  })
  let calls = 0
  let notes = 0
  const result = await a.send(turn, {
    async *generate(input) {
      if (input.purpose) {
        notes++
        yield { type: 'completed', usage: 1, reply: { kind: 'text', text: 'note' } }
        return
      }
      calls++
      yield {
        type: 'completed',
        usage: 1,
        reply: { kind: 'tool', action: { name: 'memory.read', args: { ref: 'memory:directory' } } },
      }
    },
  })
  // Condensing a full context is charged but is not one of the three hundred steps.
  expect(notes).toBeGreaterThan(0)
  expect(result).toMatchObject({
    status: 'failed',
    output: 'step_limit_reached',
    usage: 300 + notes,
  })
  expect(calls).toBe(300)
  db.close()
}, 30000)
test('Being defaults to unlimited steps and no token cap through the public Agent limits', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, {
    scope,
    identity,
    now: () => 42,
    allowance: { interactive: null },
    context: 200000,
  })
  let calls = 0
  const result = await a.send(turn, {
    async *generate() {
      calls++
      yield {
        type: 'completed',
        usage: 1,
        reply:
          calls <= 305
            ? { kind: 'tool', action: { name: 'memory.read', args: { ref: 'memory:directory' } } }
            : { kind: 'text', text: 'done' },
      }
    },
  })
  expect(result).toMatchObject({ status: 'completed', output: 'done', usage: 306 })
  expect(calls).toBe(306)
  expect(a.balance().interactive).toBeNull()
  db.close()
}, 30000)
test('unlimited steps with a finite wallet bound the turn by the wallet balance', async () => {
  const db = new DatabaseSync(':memory:')
  const a = openBeing(db, {
    scope,
    identity,
    now: () => 42,
    allowance: { interactive: 1000 },
    steps: Number.MAX_SAFE_INTEGER,
  })
  const result = await a.send(turn, {
    async *generate() {
      yield { type: 'completed', usage: 4, reply: { kind: 'text', text: 'ok' } }
    },
  })
  expect(result).toMatchObject({ status: 'completed', output: 'ok', usage: 4 })
  expect(a.balance()).toEqual({ interactive: 996, maintenance: 0, pending: null })
  const empty = openBeing(db, {
    scope: { ...scope, id: 'empty' },
    identity,
    now: () => 42,
    allowance: { interactive: 0 },
    steps: Number.MAX_SAFE_INTEGER,
  })
  const idle = script()
  expect(await empty.send({ ...turn, session: 'empty' }, idle.provider)).toEqual({
    status: 'deferred',
    reason: 'budget',
  })
  idle.verify()
  db.close()
})
