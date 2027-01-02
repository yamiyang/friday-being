import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openMemoStore,
  memoLine,
  memoTools,
  MEMO_POLICY,
  MemoFailure,
} from '../../packages/being/src/memo.js'
import * as client from '../../packages/being/src/client.js'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'memo-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  let now = 1_000
  const file = join(dir, 'memo.sqlite')
  const store = openMemoStore(file, () => now++)
  onTestFinished(() => store.close())
  return { dir, file, store, advance: (ms: number) => (now += ms) }
}
const ctx = { scope: { session: 'group:g1' }, operationId: 'op', signal: new AbortController().signal } as any
const answer = (content: string) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { completion_tokens: 2, prompt_tokens: 4 },
  })
const toolCall = (id: string, name: string, args: object) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          tool_calls: [
            { type: 'function', id, function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
    usage: { completion_tokens: 3, prompt_tokens: 4 },
  })

test('memo store persists CRUD, filters, sorting and isolates Beings', () => {
  const { file, store, advance } = setup()
  const a = store.add('Rio', {
    title: '电影会准备',
    notes: '确认场地和时间',
    priority: 2,
    due: '2027-01-05',
    tags: ['pinned', 'movie'],
    links: ['https://example.test/a'],
    sessionId: 'group:g1',
  })
  const b = store.add('Rio', { title: '普通任务', priority: 4 })
  const c = store.add('Rio', { title: '高优先级', priority: 1, due: '2027-01-02' })
  const done = store.add('Rio', { title: '已完成', status: 'done' })
  const archived = store.add('Rio', { title: '已归档', status: 'archived' })
  const other = store.add('Nova', { title: '别人的任务' })
  expect(a).toMatchObject({ being: 'Rio', status: 'todo', priority: 2, completed_at: null })
  expect(store.get('Rio', a.id)?.title).toBe('电影会准备')
  expect(store.get('Nova', a.id)).toBeUndefined()
  expect(() => store.mustGet('Nova', a.id)).toThrow('NOT_FOUND')
  expect(() => store.remove('Rio', 'missing')).toThrow('NOT_FOUND')
  expect(store.list('Rio').map((memo) => memo.title)).toEqual(['电影会准备', '高优先级', '普通任务'])
  expect(store.list('Rio', { tag: 'pinned' }).map((memo) => memo.id)).toEqual([a.id])
  expect(store.list('Rio', { status: 'done' }).map((memo) => memo.id)).toEqual([done.id])
  const all = store.list('Rio', { status: 'all' }).map((memo) => memo.id)
  expect(all).toHaveLength(5)
  expect(new Set(all)).toEqual(new Set([a.id, b.id, c.id, done.id, archived.id]))
  expect(store.list('Nova').map((memo) => memo.id)).toEqual([other.id])
  expect(store.list('Rio', { limit: 1 }).map((memo) => memo.id)).toEqual([a.id])
  expect(store.list('Rio', { limit: 0 }).length).toBe(1)
  expect(store.list('Rio', { limit: 100 }).length).toBe(3)
  expect(() => store.list('Rio', { limit: 1.5 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.list('Rio', { status: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(store.search('Rio', '场地').map((memo) => memo.id)).toEqual([a.id])
  expect(store.search('Rio', 'movie 场地').map((memo) => memo.id)).toEqual([a.id])
  expect(store.search('Rio', '已完成').map((memo) => memo.id)).toEqual([done.id])
  expect(store.search('Rio', '已归档', { status: 'active' })).toEqual([])
  expect(() => store.search('Rio', '   ')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'x', { limit: 2.5 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'x', { status: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(store.active('Rio', 2).map((memo) => memo.id)).toEqual([a.id, c.id])
  expect(memoLine(a)).toContain('pinned')
  expect(memoLine(a)).toContain('due:2027-01-05')
  expect(memoLine(a)).toContain('session:group:g1')
  expect(memoLine(b)).not.toContain('pinned')

  advance(100)
  const updated = store.update('Rio', a.id, {
    title: '电影会准备2',
    notes: '新备注',
    priority: 1,
    due: null,
    tags: [],
    links: [],
    sessionId: null,
    status: 'doing',
  })
  expect(updated).toMatchObject({ title: '电影会准备2', notes: '新备注', due: null, tags: [], links: [], session_id: null, status: 'doing' })
  const completed = store.done('Rio', a.id)
  expect(completed.status).toBe('done')
  expect(completed.completed_at).toBeTypeOf('number')
  const again = store.done('Rio', a.id)
  expect(again.completed_at).toBe(completed.completed_at)
  const restored = store.restore('Rio', a.id)
  expect(restored).toMatchObject({ status: 'todo', completed_at: null })
  const archivedBack = store.archive('Rio', a.id)
  expect(archivedBack.status).toBe('archived')
  expect(store.restore('Rio', a.id).status).toBe('todo')
  const removed = store.remove('Rio', b.id)
  expect(removed.id).toBe(b.id)
  expect(store.get('Rio', b.id)).toBeUndefined()
  const changed = store.update('Rio', c.id, {})
  expect(changed.title).toBe('高优先级')
  expect(statSync(file).isFile()).toBe(true)

  // Invalid fields with detailed store errors.
  expect(() => store.add('Rio', { title: '' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: undefined as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: null as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 42 as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.list('Rio', { tag: 't'.repeat(33) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'q'.repeat(101))).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x'.repeat(201) })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: 'x', notes: 'n'.repeat(4001) })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: 'x', status: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', status: 1 as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: 0 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: 2.5 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: '2' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 'tomorrow' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 'd'.repeat(65) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 123 as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: Array(21).fill('a') })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: [''] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: ['a'.repeat(33)] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: [1 as any] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: 'not-array' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', links: ['a'.repeat(513)] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', sessionId: 's'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', sessionId: 1 as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { title: '' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { title: null as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { status: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { priority: 9 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { due: 'bad' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { tags: [1 as any] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { links: [''] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { sessionId: 's'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', 'missing', {})).toThrow('NOT_FOUND')
  expect(() => store.deleteBeing('')).toThrow('INVALID_ARGUMENTS')
  expect(store.add('Rio', { title: '日期格式', due: '2027-01-02T10:20:30Z' }).due).toBe('2027-01-02T10:20:30Z')
  expect(store.add('Rio', { title: '空日期', due: null }).due).toBeNull()
  expect(store.add('Rio', { title: '空会话', sessionId: null }).session_id).toBeNull()
  expect(store.add('Rio', { title: '空标签', tags: null as any, links: null as any })).toMatchObject({ tags: [], links: [] })
})

test('memo store errors carry structured field details', () => {
  const { store } = setup()
  try {
    store.add('Rio', { title: 'x'.repeat(201) })
    throw Error('expected failure')
  } catch (error) {
    expect(error).toBeInstanceOf(MemoFailure)
    expect((error as MemoFailure).detail).toMatchObject({
      code: 'MEMO_TOO_LONG',
      field: 'title',
      length: 201,
      limit: 200,
      hint: expect.any(String),
    })
    expect((error as Error).message).toContain('MEMO_TOO_LONG: title')
  }
  try {
    store.mustGet('Rio', 'missing')
    throw Error('expected failure')
  } catch (error) {
    expect((error as MemoFailure).detail).toMatchObject({
      code: 'NOT_FOUND',
      field: 'id',
      id: 'missing',
    })
  }
})

test('memo store reopens persisted data after restart', () => {
  const { file, store } = setup()
  const memo = store.add('Rio', { title: '重启后还在', notes: 'persist' })
  store.close()
  const reopened = openMemoStore(file, () => 9_999)
  onTestFinished(() => reopened.close())
  expect(reopened.get('Rio', memo.id)).toMatchObject({ title: '重启后还在', notes: 'persist' })
  expect(reopened.active('Rio').map((entry) => entry.id)).toEqual([memo.id])
  expect(reopened.inspect('Rio').memos.map((entry) => entry.title)).toEqual(['重启后还在'])
  expect(reopened.inspect('Rio')).toMatchObject({ activeCount: 1, doneCount: 0 })
})

test('memo tools cover CRUD, clear semantics, detailed errors, trace and isolation without approval', async () => {
  const { store } = setup()
  const events: { type: string; data: Record<string, unknown> }[] = []
  const provider = memoTools(store, 'Rio', (type, data) => events.push({ type, data }))
  const quiet = memoTools(store, 'Nova')
  expect(provider.tools.every((tool) => tool.write === false && tool.approval === false)).toBe(true)
  const call = async (p: ReturnType<typeof memoTools>, name: string, args: Record<string, unknown>) =>
    JSON.parse(String(await p.tools.find((tool) => tool.name === name)!.execute(args as any, ctx)))
  const errorOf = (result: any) => {
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: expect.any(String),
      tool: expect.any(String),
      field: expect.any(String),
      message: expect.any(String),
      hint: expect.any(String),
    })
    expect(result.error.message.startsWith(`${result.error.code}: ${result.error.tool}.${result.error.field} `)).toBe(true)
    return result.error
  }
  const addTool = provider.tools.find((tool) => tool.name === 'memo.add')!
  const updateTool = provider.tools.find((tool) => tool.name === 'memo.update')!
  expect(addTool.fields).toEqual(['title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id'])
  expect(addTool.optional).toEqual(['title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id'])
  expect(updateTool.fields).toEqual(['id', 'title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id', 'clear'])
  expect(updateTool.optional).toEqual(['id', 'title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id', 'clear'])
  expect(updateTool.description).toContain('notes="" clears notes')
  expect(updateTool.description).toContain('title="" is rejected')
  expect(updateTool.description).toContain('clear="notes,due"')
  expect(updateTool.description).toContain('memo.update(id="...", notes="new SHA")')
  expect(updateTool.description).toContain('MEMO_TOO_LONG')

  const added = await call(provider, 'memo.add', {
    title: '任务A',
    notes: '说明',
    status: '',
    priority: '1',
    due: '2027-02-01',
    tags: 'pinned,work',
    links: '["https://example.test/a"]',
    session_id: '',
  })
  expect(added).toMatchObject({ being: 'Rio', title: '任务A', status: 'todo', priority: 1, tags: ['pinned', 'work'], links: ['https://example.test/a'], session_id: 'group:g1' })
  const minimal = await call(provider, 'memo.add', { title: '任务B' })
  expect(minimal).toMatchObject({ status: 'todo', priority: 3, notes: '', due: null, tags: [], links: [], session_id: 'group:g1' })
  const list = await call(provider, 'memo.list', { status: '', tag: '', limit: '' })
  expect(list.count).toBe(2)
  expect((await call(provider, 'memo.list', { status: 'all', tag: 'pinned', limit: '1' })).memos.map((m: any) => m.id)).toEqual([added.id])
  expect((await call(provider, 'memo.get', { id: added.id })).title).toBe('任务A')

  // Update only id + notes works through optional fields.
  const notesOnly = await call(provider, 'memo.update', { id: added.id, notes: '说明2' })
  expect(notesOnly).toMatchObject({ title: '任务A', notes: '说明2', priority: 1, due: '2027-02-01', tags: ['pinned', 'work'] })
  expect(await call(provider, 'memo.update', { id: added.id, notes: '' })).toMatchObject({ notes: '', title: '任务A' })
  expect(await call(provider, 'memo.update', {
    id: added.id, title: '任务A2', notes: '说明3', status: 'todo', priority: '2', due: 'clear', tags: '["work"]', links: 'clear', session_id: 'clear',
  })).toMatchObject({ title: '任务A2', notes: '说明3', priority: 2, due: null, tags: ['work'], links: [], session_id: null })
  expect(await call(provider, 'memo.update', {
    id: added.id, due: '2027-03-01', session_id: 'desk', tags: 'a,b', links: '["https://x"]', notes: 'n',
  })).toMatchObject({ due: '2027-03-01', session_id: 'desk', tags: ['a', 'b'], links: ['https://x'], notes: 'n' })
  expect(await call(provider, 'memo.update', {
    id: added.id, clear: ['notes', 'due', 'session_id', 'tags', 'links'],
  })).toMatchObject({ title: '任务A2', notes: '', due: null, session_id: null, tags: [], links: [] })
  expect(await call(provider, 'memo.update', {
    id: added.id, due: '2027-04-01', session_id: 'desk', tags: '["a"]', links: '["https://y"]', notes: 'keep',
  })).toMatchObject({ due: '2027-04-01', session_id: 'desk', tags: ['a'], links: ['https://y'], notes: 'keep' })
  expect(await call(provider, 'memo.update', { id: added.id, clear: 'notes,due' })).toMatchObject({ notes: '', due: null, session_id: 'desk', tags: ['a'], links: ['https://y'] })
  expect(await call(provider, 'memo.update', { id: added.id, clear: '["tags","links"]' })).toMatchObject({ tags: [], links: [] })
  expect(await call(provider, 'memo.update', { id: added.id, tags: '', links: [] })).toMatchObject({ tags: [], links: [] })
  expect(await call(provider, 'memo.update', { id: added.id, status: '', priority: '', due: '', session_id: '' })).toMatchObject({ status: 'todo', priority: 2, due: null, session_id: null })
  expect(await call(provider, 'memo.update', { id: added.id, clear: '' })).toMatchObject({ title: '任务A2' })
  expect(await call(provider, 'memo.update', { id: added.id, clear: '[]' })).toMatchObject({ title: '任务A2' })
  expect(await call(provider, 'memo.update', { id: added.id, tags: ['array', 'tags'] })).toMatchObject({ tags: ['array', 'tags'] })
  expect(await call(provider, 'memo.update', { id: added.id, tags: 'clear', links: 'clear' })).toMatchObject({ tags: [], links: [] })

  // Detailed errors keep the stored memo unchanged.
  const before = store.get('Rio', added.id)
  const titleEmpty = errorOf(await call(provider, 'memo.update', { id: added.id, title: '' }))
  expect(titleEmpty).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'title', received: '' })
  expect(titleEmpty.message).toContain('memo.update.title must not be empty')
  const titleLong = errorOf(await call(provider, 'memo.update', { id: added.id, title: 'x'.repeat(201) }))
  expect(titleLong).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title', length: 201, limit: 200 })
  const notesLong = errorOf(await call(provider, 'memo.update', { id: added.id, notes: '中'.repeat(201) }))
  expect(notesLong).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'notes', length: 201, limit: 200 })
  const combinedLong = errorOf(await call(provider, 'memo.update', { id: added.id, title: '中'.repeat(100), notes: '😀'.repeat(101) }))
  expect(combinedLong).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title+notes', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, status: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'status', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, priority: '9' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'priority', received: '9' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, due: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'due', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, session_id: 's'.repeat(201) }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'session_id', limit: 200, length: 201 })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, tags: '["bad",1]' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'tags', received: 'number' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, links: 'a'.repeat(513) }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'links', limit: 512, length: 513 })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: 'title' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'title' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: '[bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: '[bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: [1] }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'number' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: 42 }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'number' })
  expect(errorOf(await call(provider, 'memo.update', { id: 'missing', notes: 'x' }))).toMatchObject({ code: 'NOT_FOUND', field: 'id', id: 'missing' })
  expect(store.get('Rio', added.id)).toEqual(before)

  expect((await call(provider, 'memo.search', { query: '说明3', status: '', limit: '10' })).count).toBe(0)
  expect((await call(provider, 'memo.search', { query: '任务B', status: 'active', limit: '' })).count).toBe(1)
  expect((await call(provider, 'memo.done', { id: added.id })).status).toBe('done')
  expect((await call(provider, 'memo.archive', { id: added.id })).status).toBe('archived')
  expect((await call(provider, 'memo.restore', { id: added.id })).status).toBe('todo')
  expect((await call(provider, 'memo.remove', { id: added.id })).removed.id).toBe(added.id)
  expect(events.map((event) => event.type)).toContain('memo.add')
  expect(events.map((event) => event.type)).toContain('memo.update')
  expect(events.map((event) => event.type)).toContain('memo.remove')

  // Nova cannot see Rio's memo; quiet tools have no trace callback.
  const nova = await call(quiet, 'memo.add', { title: 'Nova任务' })
  expect(nova.being).toBe('Nova')
  expect((await call(quiet, 'memo.list', { status: '', tag: '', limit: '' })).memos.map((m: any) => m.id)).toEqual([nova.id])
  expect(errorOf(await call(provider, 'memo.get', { id: nova.id }))).toMatchObject({ code: 'NOT_FOUND', field: 'id', id: nova.id })
  // Rapid sequential CRUD calls stay isolated and consistent.
  for (let i = 0; i < 10; i++) {
    const loop = await call(quiet, 'memo.add', { title: 'loop' + i })
    await call(quiet, 'memo.update', { id: loop.id, title: 'loop' + i + 'b', notes: '', status: 'doing', priority: '2' })
    await call(quiet, 'memo.done', { id: loop.id })
  }
  expect((await call(quiet, 'memo.list', { status: 'done', tag: '', limit: '50' })).count).toBe(10)

  // Tool argument validation branches return detailed structured errors.
  expect(errorOf(await call(provider, 'memo.add', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'title', received: '' })
  expect(errorOf(await call(provider, 'memo.add', { title: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'title', received: '' })
  expect(errorOf(await call(provider, 'memo.update', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', received: '' })
  expect(errorOf(await call(provider, 'memo.done', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', received: '' })
  expect(errorOf(await call(provider, 'memo.search', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'query', received: '' })
  expect((await call(provider, 'memo.list', {})).count).toBeGreaterThan(0)
  expect(errorOf(await call(provider, 'memo.add', { title: 42 }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'title', received: 'number' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x'.repeat(201) }))).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', notes: 'x'.repeat(201) }))).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'notes', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x'.repeat(100), notes: 'y'.repeat(101) }))).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title+notes', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', priority: '9' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'priority', received: '9' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', status: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'status', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', tags: '["bad",1]' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'tags', received: 'number' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', tags: '[bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'tags', received: '[bad' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', tags: 42 }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'tags', received: 'number' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', due: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'due', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', due: 'd'.repeat(65) }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'due', limit: 64, length: 65 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', due: 42 }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'due', received: 'number' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', session_id: 's'.repeat(201) }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'session_id', limit: 200, length: 201 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', session_id: 42 }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'session_id', received: 'number' })
  expect(errorOf(await call(provider, 'memo.list', { status: 'bad', tag: '', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'status', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.list', { status: '', tag: '', limit: 'x' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'limit', received: 'x' })
  expect(errorOf(await call(provider, 'memo.search', { query: '', status: '', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'query', received: '' })
  expect(errorOf(await call(provider, 'memo.search', { query: 'q'.repeat(101), status: '', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'query', limit: 100, length: 101 })
  expect(errorOf(await call(provider, 'memo.search', { query: 'x', status: 'bad', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'status', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.search', { query: 'x', status: '', limit: 'x' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'limit', received: 'x' })
  expect(errorOf(await call(provider, 'memo.get', { id: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', received: '' })
  expect(errorOf(await call(provider, 'memo.get', { id: 'i'.repeat(201) }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', limit: 200, length: 201 })
  for (const tool of ['memo.done', 'memo.archive', 'memo.restore', 'memo.remove'])
    expect(errorOf(await call(provider, tool, { id: 'missing' }))).toMatchObject({ code: 'NOT_FOUND', field: 'id', id: 'missing' })
  await expect(call(provider, 'memo.done', { id: minimal.id })).resolves.toMatchObject({ status: 'done' })
  await expect(call(provider, 'memo.restore', { id: minimal.id })).resolves.toMatchObject({ status: 'todo' })
  expect(MEMO_POLICY).toContain('memo.add')

  // Unexpected errors are converted into a structured tool result instead of a generic failure.
  const broken = { ...store, add() { throw Error('boom') } } as any
  const brokenTools = memoTools(broken, 'Rio')
  expect(await call(brokenTools, 'memo.add', { title: 'x' })).toMatchObject({
    ok: false,
    error: {
      code: 'TOOL_FAILED',
      tool: 'memo.add',
      field: 'request',
      message: expect.stringContaining('memo.add.request Error: boom'),
      hint: expect.any(String),
    },
  })
})

test('memo content limit is 200 Unicode code points across title and notes', () => {
  const { store } = setup()
  const emoji = '😀'.repeat(100)
  const chinese = '中'.repeat(100)
  const exact = store.add('Rio', { title: emoji, notes: chinese })
  expect([...exact.title].length).toBe(100)
  expect([...exact.notes].length).toBe(100)
  expect([...exact.title].length + [...exact.notes].length).toBe(200)
  const titleOnly = store.add('Rio', { title: '😀'.repeat(200) })
  expect([...titleOnly.title].length).toBe(200)
  expect(() => store.add('Rio', { title: emoji, notes: chinese + 'x' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: '😀'.repeat(201) })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: '中'.repeat(201) })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: 'x', notes: '中'.repeat(200) })).toThrow('MEMO_TOO_LONG')
  expect(store.list('Rio', { status: 'all' })).toHaveLength(2)
  expect(() => store.update('Rio', exact.id, { notes: chinese + 'y' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.update('Rio', exact.id, { title: emoji + 'z' })).toThrow('MEMO_TOO_LONG')
  expect(store.get('Rio', exact.id)).toMatchObject({ title: emoji, notes: chinese })
  const updated = store.update('Rio', exact.id, { notes: '中'.repeat(100) })
  expect([...updated.notes].length).toBe(100)
  const cleared = store.update('Rio', exact.id, { notes: '' })
  expect(cleared.notes).toBe('')
  const long = memoLine({
    ...exact,
    title: '中'.repeat(200),
    due: '2027-01-02',
    session_id: 'session-long',
    tags: ['pinned'],
  })
  expect([...long].length).toBeLessThanOrEqual(200)
  expect(long.endsWith('…')).toBe(true)
  expect([...memoLine(exact)].length).toBeLessThanOrEqual(200)
})

test('memo tools return MEMO_TOO_LONG details on add and update without writing', async () => {
  const { store } = setup()
  const provider = memoTools(store, 'Rio')
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String(await provider.tools.find((tool) => tool.name === name)!.execute(args as any, ctx)))
  const added = await call('memo.add', { title: '😀'.repeat(100), notes: '中'.repeat(100) })
  expect([...added.title].length + [...added.notes].length).toBe(200)
  expect(await call('memo.add', { title: '😀'.repeat(100), notes: '中'.repeat(101) })).toMatchObject({
    ok: false,
    error: { code: 'MEMO_TOO_LONG', tool: 'memo.add', field: 'title+notes', length: 201, limit: 200 },
  })
  expect(await call('memo.update', { id: added.id, notes: '中'.repeat(101) })).toMatchObject({
    ok: false,
    error: { code: 'MEMO_TOO_LONG', tool: 'memo.update', field: 'title+notes', length: 201, limit: 200 },
  })
  expect(store.get('Rio', added.id)).toMatchObject({ title: '😀'.repeat(100), notes: '中'.repeat(100) })
})

test('real runtime model tool calls update only id+notes and return detailed errors in history', async () => {
  const dir = setup().dir
  const identity = { name: 'Rio', gender: '', persona: 'reader' }
  const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  const existing = library.memo.add('Rio', { title: '旧任务', notes: 'old SHA' })
  const second = library.memo.add('Rio', { title: '第二', notes: 'clear me', tags: ['a', 'b'] })
  library.close()
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(toolCall('c1', 'memo_update', { id: existing.id, notes: 'new SHA' }))
    .mockResolvedValueOnce(toolCall('c2', 'memo_update', { id: existing.id, title: '' }))
    .mockResolvedValueOnce(toolCall('c3', 'memo_update', { id: existing.id, notes: 'x'.repeat(201) }))
    .mockResolvedValueOnce(toolCall('c4', 'memo_update', { id: second.id, clear: ['notes', 'tags'] }))
    .mockResolvedValueOnce(answer('updated'))
  const rt = client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport)
  try {
    await rt.submit({
      name: 'Rio',
      session: 's1',
      id: 't1',
      identity,
      model,
      cwd: dir,
      message: 'update notes',
    })
    expect(rt.read({ name: 'Rio', session: 's1', id: 't1' }, 0)?.reply).toMatchObject({
      type: 'done',
      output: 'updated',
    })
    const reopened = client.openLibrary(dir, {}, dir)
    try {
      expect(reopened.memo.get('Rio', existing.id)).toMatchObject({
        title: '旧任务',
        notes: 'new SHA',
      })
      expect(reopened.memo.get('Rio', second.id)).toMatchObject({
        title: '第二',
        notes: '',
        tags: [],
      })
    } finally {
      reopened.close()
    }
    const bodies = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies).toHaveLength(5)
    const lastToolResult = (body: (typeof bodies)[number]) => {
      const messages = body.messages as { role: string; content?: string }[]
      return JSON.parse(String(messages.filter((message) => message.role === 'tool').at(-1)!.content))
    }
    expect(lastToolResult(bodies[1])).toMatchObject({ title: '旧任务', notes: 'new SHA' })
    expect(lastToolResult(bodies[2])).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        tool: 'memo.update',
        field: 'title',
        message: 'INVALID_ARGUMENTS: memo.update.title must not be empty',
        received: '',
        hint: expect.stringContaining('Omit title to keep the current title'),
      },
    })
    expect(lastToolResult(bodies[3])).toMatchObject({
      ok: false,
      error: {
        code: 'MEMO_TOO_LONG',
        tool: 'memo.update',
        field: 'notes',
        limit: 200,
        length: 201,
        message: 'MEMO_TOO_LONG: memo.update.notes must be at most 200 Unicode code points (got 201)',
        hint: expect.stringContaining('Use notes:\"\" to clear notes'),
      },
    })
    expect(lastToolResult(bodies[4])).toMatchObject({
      id: second.id,
      notes: '',
      tags: [],
      title: '第二',
    })
  } finally {
    await rt.close()
  }
})

test('inspect returns active memo summary snapshot with counts and Being isolation', () => {
  const { store } = setup()
  expect(store.inspect('Rio')).toEqual({ memos: [], activeCount: 0, doneCount: 0 })
  const pinned = store.add('Rio', {
    title: '置顶任务', notes: '备注', priority: 5, due: '2027-01-05', tags: ['pinned'], sessionId: 'group:g1',
  })
  const urgent = store.add('Rio', { title: '高优先', priority: 1, due: '2027-01-03' })
  for (let i = 0; i < 12; i++) store.add('Rio', { title: '普通' + i, priority: 3 })
  store.add('Rio', { title: '完成1', status: 'done' })
  store.add('Rio', { title: '完成2', status: 'done' })
  store.add('Rio', { title: '归档', status: 'archived' })
  store.add('Nova', { title: '别人的' })
  const view = store.inspect('Rio')
  expect(view.activeCount).toBe(14)
  expect(view.doneCount).toBe(2)
  expect(view.memos).toHaveLength(12)
  expect(view.memos[0]).toEqual({
    id: pinned.id,
    title: '置顶任务',
    notes: '备注',
    status: 'todo',
    priority: 5,
    due: '2027-01-05',
    tags: ['pinned'],
    session_id: 'group:g1',
    updated_at: expect.any(Number),
  })
  expect(view.memos[1]).toMatchObject({ id: urgent.id, title: '高优先', priority: 1, due: '2027-01-03' })
  expect(JSON.stringify(view)).not.toContain('别人的')
  expect(JSON.stringify(view)).not.toContain('归档')
  expect(JSON.stringify(view)).not.toContain('完成1')
  store.done('Rio', urgent.id)
  store.archive('Rio', pinned.id)
  const next = store.inspect('Rio')
  expect(next.activeCount).toBe(12)
  expect(next.doneCount).toBe(3)
  expect(next.memos.map((memo) => memo.id)).not.toContain(urgent.id)
  expect(next.memos.map((memo) => memo.id)).not.toContain(pinned.id)
  expect(store.inspect('Nova')).toMatchObject({ activeCount: 1, doneCount: 0 })
})

test('inspect stays consistent during rapid memo CRUD', () => {
  const { store } = setup()
  for (let i = 0; i < 30; i++) {
    const added = store.add('Rio', { title: 'rapid' + i, priority: (i % 5) + 1 })
    const snapshot = store.inspect('Rio')
    expect(snapshot.memos.length).toBe(Math.min(12, snapshot.activeCount))
    if (snapshot.activeCount <= 12)
      expect(snapshot.memos.some((memo) => memo.id === added.id)).toBe(true)
    if (i % 3 === 0) store.update('Rio', added.id, { status: 'doing', notes: 'working' })
    if (i % 2 === 0) store.done('Rio', added.id)
  }
  const final = store.inspect('Rio')
  expect(final.activeCount).toBe(15)
  expect(final.doneCount).toBe(15)
  expect(final.memos).toHaveLength(12)
})
