import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import {
  readFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openBeing } from '../../packages/being/src/index.js'
import {
  explainError,
  openLibrary,
  saveModelProfile,
  validateProvider,
} from '../../packages/being/src/client.js'
import { openPersonal, personalBodies } from '../../packages/being/src/personal.js'
const identity = { name: 'River', gender: '', persona: 'reader' }
const model = { baseURL: 'https://test.invalid/v1', model: 'test', apiKey: 'fixture' }
const signal = new AbortController().signal
const failure = (code: string, text: RegExp, retry = true) => ({
  type: 'error',
  code,
  text: expect.stringMatching(text),
  ...(retry && { retry: true }),
})
const clean: (() => void)[] = []
afterEach(() => {
  while (clean.length) clean.pop()!()
})
function directory() {
  const home = mkdtempSync(join(tmpdir(), 'being-client-'))
  clean.push(() => rmSync(home, { recursive: true, force: true }))
  return home
}
function fixture(env: NodeJS.ProcessEnv = {}) {
  const home = directory()
  const library = openLibrary(home, env, home)
  clean.push(library.close)
  const transport = vi.fn<typeof fetch>()
  return {
    home,
    library,
    transport,
    connect: () => library.open(identity, { ...model, transport, stream: true }),
  }
}
const answer = (content = 'yes') =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { completion_tokens: 1, prompt_tokens: 4 },
  })
test('opens one CLI identity and forwards native events and memory without adding instructions', async () => {
  const { library, connect, transport } = fixture()
  expect(library.list()).toEqual([])
  expect(() => validateProvider({ ...model, apiKey: '' })).toThrow()
  const p = connect()
  expect(library.list()).toEqual([identity])
  expect(p.busy()).toBe(false)
  expect(p.viewing('one')).toBe(false)
  const call = {
    id: '1',
    type: 'function',
    function: {
      name: 'memory_remember',
      arguments: JSON.stringify({ label: 'Book', detail: 'Dune' }),
    },
  }
  transport
    .mockResolvedValueOnce(
      Response.json({
        choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }],
        usage: { completion_tokens: 2, prompt_tokens: 3 },
      }),
    )
    .mockResolvedValueOnce(answer())
  const emit = vi.fn()
  expect(await p.send('one', 'Store this', emit, signal)).toEqual({
    type: 'done',
    steps: 2,
    used: 3,
    output: 'yes',
  })
  expect(p.viewing('one')).toBe(true)
  const body = JSON.parse(String(transport.mock.calls[0]![1]!.body))
  expect(body.tools.map((t: any) => t.function.name).sort()).toEqual(
    p.tools.map((n) => n.replace('.', '_')).sort(),
  )
  expect(emit.mock.calls.map(([e]) => e.type)).toEqual([
    'thinking',
    'tool',
    'result',
    'thinking',
    'text',
  ])
  const copy = library.open({ ...identity, persona: 'changed' })
  const report = copy.inspect('one')
  expect(copy.composerState()).toEqual({
    effort: report.state.reasoningEffort,
    context: undefined,
  })
  expect(copy.composerState('one')).toEqual({
    effort: report.state.reasoningEffort,
    context: { used: expect.any(Number), limit: expect.any(Number) },
  })
  expect(report.balance.interactive).toBeNull()
  expect(report.learned[0]?.text).toBe('Dune')
  expect(report.recent).toHaveLength(1)
  expect(report.life.contacts).toBe(1)
  expect(report.dreams).toEqual([])
  expect(report.links).toEqual([])
  expect(library.list()).toEqual([identity])
  await expect(copy.send('one', 'hello', emit, signal)).rejects.toThrow()
  await p.drain()
})
test('reports native budget exhaustion without contacting the model', async () => {
  const { library, home, transport, connect } = fixture({
    FRIDAY_BEING_DOMAIN: 'code',
    FRIDAY_BEING_CRITIC_TOKENS: '0',
  })
  const db = new DatabaseSync(join(home, '.friday', 'being', 'memory.sqlite'))
  openBeing(db, {
    scope: { tenant: 'local', owner: 'self', id: identity.name },
    identity,
    allowance: { interactive: 0 },
    now: Date.now,
  })
  db.close()
  expect(library.list()).toEqual([identity])
  expect(await connect().send('one', 'test', vi.fn(), signal)).toEqual(
    failure('BEING_BUDGET', /out of conversation allowance/),
  )
  expect(transport).not.toHaveBeenCalled()
})
test('refuses link redirection', () => {
  const home = directory(),
    dir = join(home, '.friday', 'being')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'target'), '')
  symlinkSync(join(home, 'target'), join(dir, 'memory.sqlite'))
  expect(() => openLibrary(home, {})).toThrow()
})
test.each([
  [401, 'PROVIDER_AUTH', /credentials/],
  [503, 'PROVIDER_UNAVAILABLE', /unavailable/],
  [504, 'PROVIDER_TIMEOUT', /too long/],
  [409, 'PROVIDER_REQUEST', /rejected the request/],
] as const)('holds only failed native reservations for HTTP %i', async (status, code, text) => {
  const { transport, connect } = fixture()
  transport.mockImplementation(async () => new Response('private', { status }))
  const p = connect()
  expect(await p.send('one', 'test', vi.fn(), signal)).toEqual(failure(code, text))
  expect(p.busy()).toBe(false)
})
test('forwards SSE deltas, keeps reviewer separate and respects cancellation', async () => {
  const { transport, connect } = fixture({ FRIDAY_BEING_CRITIC_MODEL: 'review' })
  const p = connect()
  const rows = [
    { choices: [{ delta: { reasoning_content: 'checking' }, finish_reason: null }] },
    { choices: [{ delta: { content: '' }, finish_reason: null }] },
    {
      choices: [{ delta: { content: 'yes' }, finish_reason: 'stop' }],
      usage: { completion_tokens: 2, prompt_tokens: 3 },
    },
  ]
  transport.mockResolvedValueOnce(
    new Response(
      rows.map((r) => 'data: ' + JSON.stringify(r) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  )
  const emit = vi.fn()
  expect((await p.send('one', 'test', emit, signal)).type).toBe('done')
  expect(emit).toHaveBeenCalledWith({ type: 'reasoning', text: 'checking' })
  transport.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer())
  await p.send('one', 'thanks', emit, signal)
  await p.drain()
  expect(JSON.parse(String(transport.mock.calls[2]![1]!.body)).model).toBe('review')
  expect((await p.send('one', 'cancelled', emit, AbortSignal.abort())).type).toBe('error')
})
test('can reopen a native database without losing an identity', () => {
  const home = directory()
  const a = openLibrary(home, {})
  a.open(identity)
  a.close()
  const b = openLibrary(home, {})
  try {
    expect(b.list()).toEqual([identity])
  } finally {
    b.close()
  }
})

function tool(name: string, args: Record<string, unknown>) {
  return Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          tool_calls: [
            { id: 'c', type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  })
}
test('personal sessions share real files without sharing context or enabling the Critic to act', async () => {
  const { home, transport, connect } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  expect(p.tools).toContain('sandbox.exec')
  const emit = vi.fn()
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: 'file.txt', content: 'test' }))
    .mockResolvedValueOnce(answer('first reply'))
  expect((await p.send('one', 'write file', emit, signal)).type).toBe('done')
  expect(readFileSync(join(home, 'file.txt'), 'utf8')).toBe('test')
  expect(emit.mock.calls.map(([e]) => e.type)).toEqual([
    'thinking',
    'tool',
    'result',
    'thinking',
    'text',
  ])
  transport.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer())
  await p.send('one', 'follow up', emit, signal)
  expect(String(transport.mock.calls[2]![1]!.body)).toContain('first reply')
  await p.send('two', 'new', emit, signal)
  expect(String(transport.mock.calls[3]![1]!.body)).not.toContain('first reply')
  await p.drain()
})
test.each(['approve', 'refuse', 'disconnect', 'delivery failure'])(
  'sensitive changes need a single live scoped decision: %s',
  async (mode) => {
    const { home, transport, connect } = fixture()
    const p = connect()
    const abort = new AbortController()
    const args = { path: 'package.json', content: '{}' }
    transport.mockResolvedValueOnce(tool('fs_write', args)).mockResolvedValueOnce(answer())
    let id = ''
    let approval = false
    const result = await p.send(
      'one',
      'save',
      (event) => {
        if (event.type === 'tool') id = event.id
        if (event.type !== 'approval') return
        approval = true
        expect(event).toEqual({ type: 'approval', name: 'fs.write', id, args })
        expect(existsSync(join(home, 'package.json'))).toBe(false)
        expect(p.approve('two', id, true)).toBe(false)
        expect(p.approve('one', 'unknown', true)).toBe(false)
        if (mode === 'disconnect') return abort.abort()
        if (mode === 'delivery failure') throw Error('closed')
        expect(p.approve('one', id, mode === 'approve')).toBe(true)
      },
      abort.signal,
    )
    expect(approval).toBe(true)
    expect(p.approve('one', id, true)).toBe(false)
    expect(p.busy()).toBe(false)
    expect(existsSync(join(home, 'package.json'))).toBe(mode === 'approve')
    if (mode === 'approve') expect(result.type).toBe('done')
    else if (mode !== 'disconnect')
      expect(result).toEqual(failure('DENIED', /^The action was declined\.$/))
  },
)
test('the CLI and owner client respect the same host opt-outs', async () => {
  for (const env of [{ FRIDAY_BEING_BODY: 'none' }, { FRIDAY_LOCAL_EXEC: '0' }]) {
    const { transport, connect } = fixture(env)
    const p = connect()
    expect(p.tools.includes('fs.read')).toBe(!env.FRIDAY_BEING_BODY)
    expect(p.tools).not.toContain('sandbox.exec')
    transport.mockResolvedValueOnce(answer())
    await p.send('one', 'hello', vi.fn(), signal)
    expect(
      JSON.parse(String(transport.mock.calls[0]![1]!.body)).tools.map((t: any) => t.function.name).sort(),
    ).toEqual(p.tools.map((n) => n.replace('.', '_')).sort())
  }
})
test('while approval is pending another call cannot replace the session or its outstanding decision', async () => {
  const { connect, transport } = fixture()
  const p = connect()
  transport.mockResolvedValueOnce(tool('fs_write', { path: 'package.json', content: '{}' }))
  let ready!: (id: string) => void
  const approval = new Promise<string>((resolve) => {
    ready = resolve
  })
  const result = p.send(
    'one',
    'write',
    (event) => {
      if (event.type === 'approval') ready(event.id)
    },
    signal,
  )
  const id = await approval
  expect(await p.send('two', 'hello', vi.fn(), signal)).toEqual(failure('BUSY', /has not finished/))
  expect(p.approve('one', id, false)).toBe(true)
  expect((await result).type).toBe('error')
  expect(transport).toHaveBeenCalledOnce()
})

test('Chat can finish a turn when the model mistakes the directory identifier for a memory ref', async () => {
  const { transport, connect } = fixture()
  const p = connect()
  transport
    .mockResolvedValueOnce(tool('memory_read', { ref: 'memory:directory' }))
    .mockResolvedValueOnce(answer('No saved notes yet.'))
  const emit = vi.fn()
  const result = await p.send('one', 'Do you remember?', emit, signal)
  expect(result).toEqual({ type: 'done', steps: 2, used: 2, output: 'No saved notes yet.' })
  expect(emit.mock.calls.map(([e]) => e.type)).toEqual([
    'thinking',
    'tool',
    'result',
    'thinking',
    'text',
  ])
  const follow = JSON.parse(String(transport.mock.calls[1]![1]!.body))
  expect(JSON.parse(follow.messages.at(-1).content)).toMatchObject({
    status: 'directory',
    entries: [],
  })
  expect(p.inspect('one').balance.pending).toBeNull()
})
test('invalid file arguments reach the actor as a failed result without review or execution', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  const emit = vi.fn()
  transport
    .mockResolvedValueOnce(tool('fs_write', { path: 42 }))
    .mockResolvedValueOnce(answer('explained'))
  expect(await p.send('one', 'save', emit, signal)).toMatchObject({
    type: 'done',
    steps: 2,
    output: 'explained',
  })
  const reply = JSON.parse(String(transport.mock.calls[1]![1]!.body)).messages.at(-1)
  expect(reply).toMatchObject({ role: 'tool', tool_call_id: 'c' })
  expect(JSON.parse(reply.content)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENTS' },
  })
  expect(emit.mock.calls[1]![0].args).toEqual({})
  expect(emit.mock.calls[2]![0]).toMatchObject({
    type: 'result',
    failed: true,
    result: reply.content,
  })
})

test('native actor sends effort over HTTP and keeps the plan fixed through a tool call', async () => {
  const { transport, connect } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  transport
    .mockResolvedValueOnce(answer())
    .mockResolvedValueOnce(tool('introspect', {}))
    .mockResolvedValueOnce(answer())
  await p.send('one', 'hello', vi.fn(), signal)
  await p.send('one', 'follow', vi.fn(), signal)
  const requests = transport.mock.calls.map(([, i]) => JSON.parse(String(i!.body)))
  expect(requests.map((x) => x.reasoning_effort)).toEqual(['medium', 'medium', 'medium'])
  expect(requests[0].messages[0]).toEqual(requests[1].messages[0])
  expect(requests[2].messages.at(-1).content).toBe('Content.')
})

test('maps Being step limit exhaustion to a distinct error code', () => {
  expect(explainError('STEP_LIMIT_REACHED', 'loop')).toMatch(/step limit/)
  expect(explainError('STEP_LIMIT_REACHED', '循环')).toMatch(/步数上限/)
})

function overwrite(home: string, value: string) {
  const dir = join(home, '.friday', 'local-body')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, createHash('sha256').update('"River"').digest('hex') + '.json')
  writeFileSync(file, value, { mode: 0o600 })
}
test('the saved mode reaches an open conversation on its next message', async () => {
  const { home, library, connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  expect(library.bodies.inspect('River')).toEqual({
    name: 'local',
    type: 'local',
    available: true,
    terminal: true,
    root: home,
    policy: { relationship: 'shared' },
    active: true,
  })
  const review = vi.fn((event: any) => {
    if (event.type === 'approval') queueMicrotask(() => p.approve('one', event.id, true))
  })
  const asked = () => review.mock.calls.filter(([e]) => e.type === 'approval').length
  async function edit() {
    review.mockClear()
    transport
      .mockResolvedValueOnce(tool('fs_write', { path: 'package.json', content: '{}' }))
      .mockResolvedValueOnce(tool('fs_read', { path: 'package.json' }))
      .mockResolvedValueOnce(answer())
    expect(await p.send('one', 'edit', review, signal)).toMatchObject({ type: 'done' })
    return asked()
  }
  expect(await edit()).toBe(1)
  expect(library.bodies.transfer('River', 'private').policy).toEqual({ relationship: 'private' })
  expect(await edit()).toBe(0)
  const lease = library.bodies.transfer('River', 'borrowed', 1).policy
  expect(lease).toMatchObject({ relationship: 'borrowed', expiresAt: expect.any(Number) })
  expect(await edit()).toBe(2)
  library.bodies.transfer('River', 'shared')
  expect(await edit()).toBe(1)
  expect(() => library.bodies.transfer('River', 'borrowed')).toThrow('INVALID_LOCAL_POLICY')
  expect(library.bodies.inspect('River').policy).toEqual({ relationship: 'shared' })
  const reopened = openLibrary(home, {}, home)
  clean.push(reopened.close)
  library.bodies.transfer('River', 'private')
  expect(reopened.bodies.inspect('River').policy).toEqual({ relationship: 'private' })
})
test('an ended lease removes the workspace and keeps the conversation', async () => {
  const { home, library, connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  library.bodies.transfer('River', 'private')
  const p = connect()
  transport.mockImplementation(async () => answer())
  await p.send('one', 'hi', vi.fn(), signal)
  overwrite(
    home,
    JSON.stringify({ version: 1, being: 'River', relationship: 'borrowed', expiresAt: 1 }),
  )
  expect(p.tools).toEqual([
    'memory.read',
    'memory.remember',
    'introspect',
    'session.list',
    'session.read',
    'session.members',
    'memo.add',
    'memo.list',
    'memo.get',
    'memo.update',
    'memo.done',
    'memo.archive',
    'memo.restore',
    'memo.remove',
    'memo.search',
  ])
  expect(await p.send('one', 'still there?', vi.fn(), signal)).toMatchObject({ type: 'done' })
  const names = transport.mock.calls.map(([, i]) =>
    JSON.parse(String(i!.body)).tools.map((t: any) => t.function.name),
  )
  expect(names[0]).toContain('fs_write')
  expect(names[1]).not.toContain('fs_write')
})
test('an unreadable mode closes the workspace until the owner saves another', async () => {
  const { home, library, connect, transport } = fixture()
  overwrite(home, 'broken')
  const p = connect()
  expect(library.bodies.inspect('River').policy).toBeNull()
  expect(p.tools).not.toContain('fs.read')
  expect(await p.send('one', 'hi', vi.fn(), signal)).toEqual(
    failure('BODY_UNAVAILABLE', /Could not open the workspace/),
  )
  expect(transport).not.toHaveBeenCalled()
  expect(p.busy()).toBe(false)
  library.bodies.transfer('River', 'shared')
  transport.mockResolvedValueOnce(answer())
  expect(await p.send('one', 'hi', vi.fn(), signal)).toMatchObject({ type: 'done' })
})
test('lending to one Being never changes what another may do', async () => {
  const { home, library, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const other = { name: 'Alex', gender: '', persona: '' }
  const open = (who: typeof other) => library.open(who, { ...model, transport })
  const [river, alex] = [open(identity), open(other)]
  library.bodies.transfer('River', 'private')
  expect(library.bodies.inspect('River').policy).toEqual({ relationship: 'private' })
  expect(library.bodies.inspect('Alex').policy).toEqual({ relationship: 'shared' })
  async function edit(person: ReturnType<typeof open>) {
    const kinds: string[] = []
    transport
      .mockResolvedValueOnce(tool('fs_write', { path: 'package.json', content: '{}' }))
      .mockResolvedValueOnce(answer())
    await person.send(
      'one',
      'edit',
      (event) => {
        kinds.push(event.type)
        if (event.type === 'approval') queueMicrotask(() => person.approve('one', event.id, true))
      },
      signal,
    )
    return kinds.includes('approval')
  }
  expect(await edit(river)).toBe(false)
  expect(await edit(alex)).toBe(true)
  expect(existsSync(join(home, 'package.json'))).toBe(true)
})
test('one conversation uses each lent Body with its own permission', async () => {
  const scope = { tenant: 't', workspace: 'w', principal: 'p', session: 's' }
  const id = 'docker@1:00000000-0000-4000-8000-000000000000'
  const actions: any[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_: string, init: RequestInit) => {
      const { method, data } = JSON.parse(String(init.body))
      if (method === 'connect') return Response.json({ id, tools: ['fs.read', 'fs.write'] })
      actions.push(data.action.args)
      return Response.json({ executionId: data.executionId, status: 'completed', result: 'saved' })
    }),
  )
  clean.push(() => vi.unstubAllGlobals())
  const { home, library, connect, transport } = fixture({
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BODY_URL: 'https://body.example',
    FRIDAY_BODY_TOKEN: 'a'.repeat(36),
    FRIDAY_BODY_SCOPE: JSON.stringify(scope),
  })
  const mine = () => library.bodies.list('River').filter((body) => body.active)
  expect(mine().map((body) => body.name)).toEqual(['local'])
  library.bodies.transfer('River', 'private', undefined, 'remote')
  expect(mine().map((body) => body.name)).toEqual(['local', 'remote'])
  const p = connect()
  const args = { path: 'package.json', content: '{}' }
  transport
    .mockResolvedValueOnce(tool('fs_write', { body: 'remote', ...args }))
    .mockResolvedValueOnce(tool('fs_write', { body: 'local', ...args }))
    .mockResolvedValueOnce(answer())
  const approvals: any[] = []
  const emit = (event: any) => {
    if (event.type !== 'approval') return
    approvals.push(event.args)
    queueMicrotask(() => p.approve('one', event.id, true))
  }
  expect(await p.send('one', 'edit both', emit, signal)).toMatchObject({ type: 'done' })
  expect(approvals).toEqual([{ body: 'local', ...args }])
  expect(actions).toEqual([args])
  expect(readFileSync(join(home, 'package.json'), 'utf8')).toBe('{}')
  await p.drain()
})
test('opening without a body offers no workspace tools and records no transfer', () => {
  const home = mkdtempSync(join(tmpdir(), 'being-no-body-'))
  clean.push(() => rmSync(home, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  clean.push(() => db.close())
  const bodies = personalBodies(home, {}, home, Date.now)
  const person = openPersonal(db, identity, {}, bodies, Date.now, undefined, '--no-body')
  expect(person.tools()).toEqual([
    'memory.read',
    'memory.remember',
    'introspect',
    'session.list',
    'session.read',
    'session.members',
  ])
  expect(person.lent()).toBeUndefined()
  expect(existsSync(join(home, '.friday'))).toBe(false)
})

const toolCall = (name: string, args: object) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          tool_calls: [
            {
              id: crypto.randomUUID(),
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
    usage: { completion_tokens: 1, prompt_tokens: 4 },
  })
const isSummary = (init?: RequestInit) => String(init!.body).includes('Write a handover note')

test('a long run of real tool results finishes, condensing history without showing the summary', async () => {
  const { home, library, connect, transport } = fixture({
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_CONTEXT: '50000',
  })
  connect()
  library.bodies.transfer('River', 'private')
  // The size pattern of a task that used to stop with a generic failure.
  const sizes = [2697, 900, 6100, 4800, 350, 8000, 1200, 5200, 3100, 90, 7000]
  sizes.forEach((size, i) => writeFileSync(join(home, i + '.txt'), 'x'.repeat(size)))
  let calls = 0
  transport.mockImplementation(async (_, init) => {
    if (isSummary(init)) return answer('SUMMARY TEXT')
    return calls < 22
      ? toolCall('fs_read', { path: (calls++ % sizes.length) + '.txt' })
      : answer('finished')
  })
  const p = connect()
  const emit = vi.fn()
  expect(await p.send('one', 'read everything', emit, signal)).toMatchObject({
    type: 'done',
    output: 'finished',
    steps: 23,
  })
  const events = emit.mock.calls.map(([event]) => event)
  expect(events.filter((e) => e.type === 'result')).toHaveLength(22)
  // History was prepared before the hard limit, so no blocking notice appeared.
  expect(events.some((e) => e.type === 'system')).toBe(false)
  expect(JSON.stringify(events)).not.toContain('SUMMARY TEXT')
  const lastMain = () =>
    String([...transport.mock.calls].reverse().find(([, init]) => !isSummary(init))![1]!.body)
  const last = lastMain()
  expect(last).toContain('SUMMARY TEXT')
  expect(last.length).toBeLessThan(50000)
  // The next message continues from the condensed record.
  await p.send('one', 'and now?', emit, signal)
  expect(lastMain()).toContain('SUMMARY TEXT')
  p.endSession('one')
  await p.send('one', 'new', emit, signal)
  expect(lastMain()).not.toContain('SUMMARY TEXT')
  await p.drain()
})

test('shows the agent notice while a blocking summary is needed', async () => {
  const { home, library, connect, transport } = fixture({
    FRIDAY_BEING_CRITIC_TOKENS: '0',
    FRIDAY_BEING_CONTEXT: '24576',
  })
  connect()
  library.bodies.transfer('River', 'private')
  const sizes = [2697, 900, 6100, 4800, 350, 8000, 1200, 5200, 3100, 90, 7000]
  sizes.forEach((size, i) => writeFileSync(join(home, i + '.txt'), 'x'.repeat(size)))
  let calls = 0
  transport.mockImplementation(async (_, init) => {
    if (isSummary(init)) return new Response('', { status: 500 })
    return calls < sizes.length * 2
      ? toolCall('fs_read', { path: (calls++ % sizes.length) + '.txt' })
      : answer('finished')
  })
  const p = connect()
  const emit = vi.fn()
  expect(await p.send('one', 'read everything', emit, signal)).toMatchObject({
    type: 'done',
    output: 'finished',
  })
  const events = emit.mock.calls.map(([event]) => event)
  expect(
    events.some(
      (e) =>
        e.type === 'system' && e.text === 'This conversation is long. Condensing older content…',
    ),
  ).toBe(true)
  await p.drain()
})

test('a message that cannot fit is reported as a full context', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CONTEXT: '4000' })
  expect(await connect().send('one', 'q'.repeat(4000), vi.fn(), signal)).toEqual(
    failure('CONTEXT_LIMIT', /does not fit/),
  )
  expect(transport).not.toHaveBeenCalled()
})

test('a failure after a possible action warns the reader and offers no retry', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  const broken = () => new Response('', { status: 503 })
  transport
    .mockResolvedValueOnce(toolCall('fs_write', { path: 'a.txt', content: 'a' }))
    .mockResolvedValueOnce(broken())
    .mockResolvedValueOnce(broken())
    .mockResolvedValueOnce(broken())
  expect(await p.send('one', '保存', vi.fn(), signal)).toEqual(
    failure('PROVIDER_UNAVAILABLE', /暂时不可用.*操作可能已执行。请先检查结果。$/, false),
  )
  // Reading changes nothing, so sending the message again is safe.
  transport
    .mockResolvedValueOnce(toolCall('fs_read', { path: 'a.txt' }))
    .mockResolvedValueOnce(broken())
    .mockResolvedValueOnce(broken())
    .mockResolvedValueOnce(broken())
  expect(await p.send('one', '读取', vi.fn(), signal)).toEqual(
    failure('PROVIDER_UNAVAILABLE', /^模型服务暂时不可用，请稍后重试。$/),
  )
})

test('names a tool and warns about a local command without help from the client', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  transport
    .mockResolvedValueOnce(toolCall('introspect', {}))
    .mockResolvedValueOnce(toolCall('sandbox_exec', { command: 'node -v' }))
  const emit = vi.fn((event: { type: string; id?: string }) => {
    if (event.type === 'approval') p.approve('one', event.id!, false)
  })
  expect(await p.send('one', '看看版本', emit, signal)).toEqual(
    failure('DENIED', /^已拒绝此操作。$/),
  )
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ name: 'introspect', title: '内省' }))
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'approval',
      name: 'sandbox.exec',
      note: expect.stringMatching(/^本机终端/),
    }),
  )
  const shell = emit.mock.calls.find(
    ([e]) => e.type === 'tool' && 'name' in e && e.name === 'sandbox.exec',
  )
  expect(shell![0]).not.toHaveProperty('title')
})

test('explains stored codes and leaves codes from elsewhere to the client', () => {
  expect(explainError('RUN_FAILED', '你好')).toBe('本轮执行失败。')
  expect(explainError('PROVIDER_NETWORK', 'hi')).toMatch(/Could not reach/)
  expect(explainError('TIMEOUT', 'hi')).toBeUndefined()
})

test('a call that could not be shown never runs, so the message is safe to send again', async () => {
  const { connect, home, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  transport.mockResolvedValueOnce(toolCall('fs_write', { path: 'a.txt', content: 'a' }))
  const emit = (event: { type: string }) => {
    if (event.type === 'tool') throw Error('closed')
  }
  const p = connect()
  expect(await p.send('one', 'save', emit, signal)).toEqual(
    failure('RUN_FAILED', /^This turn failed\.$/),
  )
  expect(existsSync(join(home, 'a.txt'))).toBe(false)
  expect(p.busy()).toBe(false)
})

test('a turn may take 999 minutes, then an unanswered approval ends with an explanation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => void vi.useRealTimers())
  const { connect, home, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  transport.mockResolvedValueOnce(toolCall('fs_write', { path: 'package.json', content: '{}' }))
  let id = ''
  const done = vi.fn()
  const turn = p.send('one', '保存', (e) => e.type === 'approval' && (id = e.id), signal).then(done)
  await vi.waitFor(() => expect(id).not.toBe(''))
  await vi.advanceTimersByTimeAsync(998 * 60000)
  expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60000)
  await turn
  // Nothing was approved, so nothing ran and the message is safe to send again.
  expect(done).toHaveBeenCalledWith(failure('TURN_TIMEOUT', /^本轮已达到时间上限，[^。]*。$/))
  expect(p.approve('one', id, true)).toBe(false)
  expect(existsSync(join(home, 'package.json'))).toBe(false)
  expect(p.busy()).toBe(false)
})

test('a silent model and an endless one both end with an explanation and no help from the client', async () => {
  const { library, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = library.open(identity, { ...model, transport, stream: true, timeoutMs: 50 })
  transport
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementationOnce(() => new Promise(() => {}))
  expect(await p.send('one', '你好', vi.fn(), signal)).toEqual(
    failure('PROVIDER_TIMEOUT', /^模型服务响应超时/),
  )
  expect(transport).toHaveBeenCalledTimes(3)
  const chunk = new TextEncoder().encode(
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(300000) } }] }) + '\n\n',
  )
  const cancel = vi.fn()
  transport.mockResolvedValueOnce(
    new Response(new ReadableStream({ pull: (c) => c.enqueue(chunk), cancel }), {
      headers: { 'content-type': 'text/event-stream' },
    }),
  )
  const q = library.open(identity, { ...model, transport, stream: true })
  expect(await q.send('one', '你好', vi.fn(), signal)).toEqual(
    failure('OUTPUT_LIMIT', /^输出超过上限，已停止。$/),
  )
  expect(cancel).toHaveBeenCalledOnce()
  expect(q.busy()).toBe(false)
})

test('long output, a bad path and a killed command are results the model can work with', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  transport
    .mockResolvedValueOnce(
      toolCall('sandbox_exec', { command: 'head -c 60000 /dev/zero | tr "\\0" x' }),
    )
    .mockResolvedValueOnce(toolCall('fs_write', { path: '/etc/absolute', content: 'a' }))
    .mockResolvedValueOnce(toolCall('sandbox_exec', { command: 'kill -9 $$' }))
    .mockResolvedValueOnce(answer('done'))
  const emit = vi.fn((event: { type: string; id?: string }) => {
    if (event.type === 'approval') p.approve('one', event.id!, true)
  })
  expect(await p.send('one', 'try', emit, signal)).toMatchObject({ type: 'done', output: 'done' })
  const results = emit.mock.calls
    .map(([event]) => event as { type: string; result: string })
    .filter(({ type }) => type === 'result')
  expect(results[0]!.result).toMatch(/bytes omitted\. Full output: /)
  expect(results[1]).toMatchObject({
    failed: true,
    result: expect.stringMatching(/relative paths/),
  })
  expect(results[2]!.result).toMatch(/exit=137$/)
})

test('after a failed turn the next message knows what was asked and done', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  transport
    .mockResolvedValueOnce(toolCall('fs_write', { path: 'plan.txt', content: 'step one' }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(answer('continued'))
  expect(await p.send('one', '搭建网站', vi.fn(), signal)).toMatchObject({ type: 'error' })
  expect(await p.send('one', '继续', vi.fn(), signal)).toMatchObject({ type: 'done' })
  const { messages } = JSON.parse(String(transport.mock.calls.at(-1)![1]!.body))
  const history = JSON.stringify(messages)
  expect(history).toContain('搭建网站')
  expect(history).toContain(
    'This turn stopped before an answer. Reason: The model service is unavailable',
  )
  expect(history).toContain('plan.txt')
})

test('one owner turn survives a temporary rejection without a second user input', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  transport
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(answer())
  const p = connect()
  expect(await p.send('one', 'hello', vi.fn(), signal)).toMatchObject({ type: 'done', steps: 1 })
  expect(transport.mock.calls[0]![1]!.body).toBe(transport.mock.calls[1]![1]!.body)
})

test('a trusted client forwards the local opt-outs even when attached to another launcher', () => {
  expect(fixture().connect().restrictions).toEqual({ localExec: true })
  expect(
    fixture({ FRIDAY_BEING_BODY: 'none', FRIDAY_LOCAL_EXEC: '0' }).connect().restrictions,
  ).toEqual({ mode: '--no-body', localExec: false })
})

test('the personal client forwards its configured daily Critic ceiling', () => {
  expect(fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' }).connect().restrictions).toMatchObject({
    criticTokens: 0,
  })
})

test('personal Chat defaults to unlimited steps and completes past three hundred tool calls', async () => {
  const { connect, transport } = fixture({ FRIDAY_BEING_CRITIC_TOKENS: '0' })
  const p = connect()
  let calls = 0
  transport.mockImplementation(async () => {
    calls++
    if (calls <= 305)
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                {
                  id: 'c' + calls,
                  type: 'function',
                  function: { name: 'memory_read', arguments: '{"ref":"memory:directory"}' },
                },
              ],
            },
          },
        ],
        usage: { completion_tokens: 1, prompt_tokens: 4 },
      })
    return answer('done')
  })
  const result = await p.send('one', 'loop', vi.fn(), signal)
  expect(result).toMatchObject({ type: 'done', output: 'done' })
  expect((result as { steps: number }).steps).toBeGreaterThan(300)
  expect(calls).toBe(306)
  await p.drain()
}, 20_000)

test('a Being without an explicit destination resolves its own default and reports readiness', async () => {
  const home = directory()
  const library = openLibrary(home, {}, home, undefined, undefined, null)
  clean.push(library.close)
  const transport = vi.fn<typeof fetch>(async () => answer())
  expect(library.describe('River')).toEqual({ model: null, ready: false, channels: false })
  const p = library.open(identity, undefined, undefined, transport)
  await expect(p.send('one', 'hi', vi.fn(), signal)).rejects.toThrow('MISSING_PROVIDER')
  await expect(p.connect({} as never)).rejects.toThrow('MISSING_PROVIDER')
  saveModelProfile(home, {
    baseURL: 'https://saved.invalid/v1',
    model: 'saved',
    apiKey: 'saved-key',
  })
  expect(library.describe('River')).toEqual({ model: 'saved', ready: true, channels: true })
  expect(await p.send('one', 'hi', vi.fn(), signal)).toEqual({
    type: 'done',
    steps: 1,
    used: 1,
    output: 'yes',
  })
  expect(String(transport.mock.calls[0]![0])).toBe('https://saved.invalid/v1/chat/completions')
  // A later profile change applies on the next message without reopening the Being.
  saveModelProfile(home, {
    baseURL: 'https://next.invalid/v1',
    model: 'next',
    apiKey: 'next-key',
  })
  expect(library.describe('River')).toEqual({ model: 'next', ready: true, channels: true })
  expect((await p.send('one', 'again', vi.fn(), signal)).type).toBe('done')
  expect(String(transport.mock.calls[1]![0])).toBe('https://next.invalid/v1/chat/completions')
  await p.drain()
})
test('the Critic uses the configured default destination', async () => {
  const home = directory()
  const env = {
    FRIDAY_BASE_URL: 'https://default.invalid/v1',
    FRIDAY_MODEL: 'default',
    FRIDAY_API_KEY: 'default-key',
    FRIDAY_BEING_CRITIC_MODEL: 'judge',
  }
  const library = openLibrary(home, env, home, undefined, undefined, null)
  clean.push(library.close)
  const transport = vi.fn<typeof fetch>(async () => answer('x'.repeat(90)))
  const p = library.open(identity, undefined, undefined, transport)
  expect((await p.send('one', 'y'.repeat(90), vi.fn(), signal)).type).toBe('done')
  await p.drain()
  const bodies = transport.mock.calls.map(([, options]) => String(options!.body))
  expect(bodies).toHaveLength(2)
  expect(JSON.parse(bodies[1]!).model).toBe('judge')
  expect(String(transport.mock.calls[1]![0])).toBe('https://default.invalid/v1/chat/completions')
})


test('refuses memo link redirection', () => {
  const home = directory(),
    dir = join(home, '.friday', 'being')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'target'), '')
  symlinkSync(join(home, 'target'), join(dir, 'memo.sqlite'))
  expect(() => openLibrary(home, {})).toThrow('INVALID_BEING_PATH')
})


test('inspect exposes only this Being memo summary for session view and empty library returns []', () => {
  const { library, connect } = fixture()
  const p = connect()
  expect(p.inspect('one')).toMatchObject({ memos: [], activeCount: 0, doneCount: 0 })
  const active = library.memo.add('River', {
    title: '可见任务', notes: '细节', priority: 1, due: '2027-01-02', tags: ['pinned'], sessionId: 'one',
  })
  library.memo.add('River', { title: '完成任务', status: 'done', sessionId: 'one' })
  library.memo.add('River', { title: '别的会话任务', sessionId: 'two' })
  library.memo.add('Nova', { title: '别的Being任务', sessionId: 'one' })
  const report = p.inspect('one')
  expect(report.memos).toEqual([
    {
      id: active.id,
      title: '可见任务',
      notes: '细节',
      status: 'todo',
      priority: 1,
      due: '2027-01-02',
      tags: ['pinned'],
      session_id: 'one',
      updated_at: expect.any(Number),
    },
  ])
  expect(report.activeCount).toBe(1)
  expect(report.doneCount).toBe(1)
  expect(JSON.stringify(report.memos)).not.toContain('别的Being任务')
  expect(JSON.stringify(report.memos)).not.toContain('别的会话任务')
  expect(JSON.stringify(report.memos)).not.toContain('完成任务')
  // Memo summary is separate from the public/session mood fields and never injected into state/life.
  expect((report.state as Record<string, unknown>).memos).toBeUndefined()
  expect((report.life as Record<string, unknown>).memos).toBeUndefined()
})
