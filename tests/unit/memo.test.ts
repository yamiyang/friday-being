import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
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
const ctx = (session = 's1') => ({ scope: { session }, operationId: 'op', signal: new AbortController().signal } as any)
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

test('memo store persists scoped CRUD, filters, sorting and isolates sessions and Beings', () => {
  const { file, store, advance } = setup()
  const a = store.add('Rio', {
    title: '电影会准备', notes: '确认场地和时间', priority: 2, due: '2027-01-05',
    tags: ['pinned', 'movie'], links: ['https://example.test/a'], sessionId: 'group:g1',
  })
  const b = store.add('Rio', { title: '普通任务', priority: 4, sessionId: 'group:g1' })
  const c = store.add('Rio', { title: '高优先级', priority: 1, due: '2027-01-02', sessionId: 'group:g1' })
  const done = store.add('Rio', { title: '已完成', status: 'done', sessionId: 'group:g1' })
  const archived = store.add('Rio', { title: '已归档', status: 'archived', sessionId: 'group:g1' })
  const otherSession = store.add('Rio', { title: '别的会话', sessionId: 's2' })
  const global = store.add('Rio', { title: '全局任务', scope: 'being', sessionId: 'ignored', tags: ['pinned'] })
  const other = store.add('Nova', { title: '别人的任务', sessionId: 'group:g1' })
  expect(a).toMatchObject({ being: 'Rio', scope: 'session', session_id: 'group:g1', status: 'todo', priority: 2, completed_at: null })
  expect(global).toMatchObject({ scope: 'being', session_id: null })
  expect(store.get('Rio', a.id)?.title).toBe('电影会准备')
  expect(store.get('Nova', a.id)).toBeUndefined()
  expect(() => store.mustGet('Nova', a.id)).toThrow('NOT_FOUND')
  expect(() => store.remove('Rio', 'missing')).toThrow('NOT_FOUND')
  expect(() => store.mustGet('Rio', a.id, '')).toThrow('INVALID_ARGUMENTS')
  expect(store.mustGet('Rio', a.id, 'group:g1').id).toBe(a.id)
  expect(store.mustGet('Rio', global.id, 's2').scope).toBe('being')
  expect(() => store.mustGet('Rio', otherSession.id, 'group:g1')).toThrow('WRONG_SESSION')

  // Default list/search is session-scoped; being is global-only; all is current + global.
  expect(store.list('Rio', { session: 'group:g1' }).map((memo) => memo.title)).toEqual(['电影会准备', '高优先级', '普通任务'])
  expect(store.list('Rio', { scope: 'session', session: 'group:g1' }).map((memo) => memo.title)).toEqual(['电影会准备', '高优先级', '普通任务'])
  expect(store.list('Rio', { scope: 'being' }).map((memo) => memo.title)).toEqual(['全局任务'])
  expect(store.list('Rio', { scope: 'all', session: 'group:g1' }).map((memo) => memo.id)).toEqual([a.id, global.id, c.id, b.id])
  expect(store.list('Rio', { scope: 'all', session: 's2' }).map((memo) => memo.id)).toEqual([global.id, otherSession.id])
  expect(store.list('Rio', { tag: 'pinned', session: 'group:g1' }).map((memo) => memo.id)).toEqual([a.id])
  expect(store.list('Rio', { status: 'done', session: 'group:g1' }).map((memo) => memo.id)).toEqual([done.id])
  expect(new Set(store.list('Rio', { status: 'all', session: 'group:g1' }).map((memo) => memo.id))).toEqual(new Set([a.id, b.id, c.id, done.id, archived.id]))
  expect(store.list('Nova', { session: 'group:g1' }).map((memo) => memo.id)).toEqual([other.id])
  expect(store.list('Rio', { limit: 1, session: 'group:g1' }).map((memo) => memo.id)).toEqual([a.id])
  expect(store.list('Rio', { limit: 0, session: 'group:g1' }).length).toBe(1)
  expect(store.list('Rio', { limit: 100, session: 'group:g1' }).length).toBe(3)
  expect(() => store.list('Rio', { limit: 1.5, session: 'group:g1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.list('Rio', { status: 'bad' as any, session: 'group:g1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.list('Rio', { scope: 'bad' as any, session: 'group:g1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.list('Rio')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', '场地')).toThrow('INVALID_ARGUMENTS')
  expect(store.search('Rio', '场地', { session: 'group:g1' }).map((memo) => memo.id)).toEqual([a.id])
  expect(store.search('Rio', '全局', { scope: 'being' }).map((memo) => memo.id)).toEqual([global.id])
  expect(store.search('Rio', '任务', { scope: 'all', session: 'group:g1' }).map((memo) => memo.id)).toEqual([global.id, b.id])
  expect(store.search('Rio', '别的', { session: 'group:g1' })).toEqual([])
  expect(store.search('Rio', 'movie 场地', { session: 'group:g1' }).map((memo) => memo.id)).toEqual([a.id])
  expect(store.search('Rio', '已完成', { session: 'group:g1' }).map((memo) => memo.id)).toEqual([done.id])
  expect(store.search('Rio', '已归档', { status: 'active', session: 'group:g1' })).toEqual([])
  expect(() => store.search('Rio', '   ', { session: 'group:g1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'x', { limit: 2.5, session: 'group:g1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'x', { status: 'bad' as any, session: 'group:g1' })).toThrow('INVALID_ARGUMENTS')
  expect(store.active('Rio', 'group:g1', 2).map((memo) => memo.id)).toEqual([a.id, global.id])
  expect(store.active('Rio', 's2').map((memo) => memo.id)).toEqual([global.id, otherSession.id])
  expect(store.activeForSessions('Rio', ['group:g1', 's2'], 10).map((memo) => memo.id)).toEqual([a.id, global.id, c.id, otherSession.id, b.id])
  expect(store.activeForSessions('Rio', [])).toEqual([])
  expect(memoLine(a)).toContain('memo:')
  expect(memoLine(a)).toContain('pinned')
  expect(memoLine(a)).toContain('due:2027-01-05')
  expect(memoLine(a)).not.toContain('session:')
  expect(memoLine(global)).toContain('[being]')
  expect(memoLine(b)).not.toContain('pinned')

  advance(100)
  const updated = store.update('Rio', a.id, {
    title: '电影会准备2', notes: '新备注', priority: 1, due: null, tags: [], links: [], status: 'doing',
  }, 'group:g1')
  expect(updated).toMatchObject({ title: '电影会准备2', notes: '新备注', due: null, tags: [], links: [], session_id: 'group:g1', status: 'doing' })
  expect(() => store.update('Rio', a.id, { notes: 'hack' }, 's2')).toThrow('WRONG_SESSION')
  expect(store.get('Rio', a.id)?.notes).toBe('新备注')
  const completed = store.done('Rio', a.id, 'group:g1')
  expect(completed.status).toBe('done')
  expect(completed.completed_at).toBeTypeOf('number')
  expect(store.done('Rio', a.id, 'group:g1').completed_at).toBe(completed.completed_at)
  expect(() => store.done('Rio', a.id, 's2')).toThrow('WRONG_SESSION')
  expect(store.restore('Rio', a.id, 'group:g1')).toMatchObject({ status: 'todo', completed_at: null })
  expect(store.archive('Rio', a.id, 'group:g1').status).toBe('archived')
  expect(() => store.archive('Rio', a.id, 's2')).toThrow('WRONG_SESSION')
  expect(() => store.restore('Rio', a.id, 's2')).toThrow('WRONG_SESSION')
  expect(() => store.remove('Rio', a.id, 's2')).toThrow('WRONG_SESSION')
  expect(store.restore('Rio', a.id, 'group:g1').status).toBe('todo')
  expect(store.done('Rio', global.id, 's2').status).toBe('done')
  expect(store.restore('Rio', global.id, 'group:g1').status).toBe('todo')
  const removed = store.remove('Rio', b.id, 'group:g1')
  expect(removed.id).toBe(b.id)
  expect(store.get('Rio', b.id)).toBeUndefined()
  expect(store.update('Rio', c.id, {}, 'group:g1').title).toBe('高优先级')
  expect(statSync(file).isFile()).toBe(true)

  // Scope transitions: explicit sharing and binding back to a session.
  const promoted = store.update('Rio', a.id, { scope: 'being' }, 'group:g1')
  expect(promoted).toMatchObject({ scope: 'being', session_id: null })
  expect(store.mustGet('Rio', a.id, 's2').scope).toBe('being')
  expect(store.list('Rio', { scope: 'session', session: 'group:g1' }).map((memo) => memo.id)).not.toContain(a.id)
  expect(store.list('Rio', { scope: 'all', session: 'group:g1' }).map((memo) => memo.id)).toContain(a.id)
  const bound = store.update('Rio', a.id, { scope: 'session', sessionId: 's2' }, 's2')
  expect(bound).toMatchObject({ scope: 'session', session_id: 's2' })
  expect(() => store.mustGet('Rio', a.id, 'group:g1')).toThrow('WRONG_SESSION')
  expect(() => store.update('Rio', global.id, { scope: 'session' }, 's2')).toThrow('INVALID_ARGUMENTS')
  expect(store.update('Rio', global.id, { scope: 'session', sessionId: 's2' }, 's2')).toMatchObject({ scope: 'session', session_id: 's2' })
  expect(store.update('Rio', otherSession.id, { scope: 'being' }, 's2')).toMatchObject({ scope: 'being', session_id: null })

  // Invalid fields with detailed store errors.
  expect(() => store.add('Rio', { title: '' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: undefined as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: null as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 42 as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', scope: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', scope: 1 as any })).toThrow('INVALID_ARGUMENTS')
  expect(store.add('Rio', { title: 'x', sessionId: 's1' }).scope).toBe('session')
  expect(() => store.list('Rio', { tag: 't'.repeat(33), session: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'q'.repeat(101), { session: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x'.repeat(201), sessionId: 's1' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: 'x', notes: 'n'.repeat(4001), sessionId: 's1' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: 'x', status: 'bad' as any, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', status: 1 as any, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: 0, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: 2.5, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: '2' as any, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 'tomorrow', sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 'd'.repeat(65), sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 123 as any, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: Array(21).fill('a'), sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: [''], sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: ['a'.repeat(33)], sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: [1 as any], sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: 'not-array' as any, sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', links: ['a'.repeat(513)], sessionId: 's1' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', sessionId: 's'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', sessionId: 1 as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { title: '' }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { title: null as any }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { status: 'bad' as any }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { priority: 9 }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { due: 'bad' }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { tags: [1 as any] }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { links: [''] }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { sessionId: 's'.repeat(201) }, 'group:g1')).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', 'missing', {}, 'group:g1')).toThrow('NOT_FOUND')
  expect(() => store.deleteBeing('')).toThrow('INVALID_ARGUMENTS')
  expect(store.add('Rio', { title: '日期格式', due: '2027-01-02T10:20:30Z', sessionId: 's1' }).due).toBe('2027-01-02T10:20:30Z')
  expect(store.add('Rio', { title: '空日期', due: null, sessionId: 's1' }).due).toBeNull()
  expect(() => store.add('Rio', { title: '空会话', sessionId: null as any })).toThrow('INVALID_ARGUMENTS')
})

test('memo store errors carry structured field details', () => {
  const { store } = setup()
  try {
    store.add('Rio', { title: 'x'.repeat(201), sessionId: 's1' })
    throw Error('expected failure')
  } catch (error) {
    expect(error).toBeInstanceOf(MemoFailure)
    expect((error as MemoFailure).detail).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title', length: 201, limit: 200, hint: expect.any(String) })
    expect((error as Error).message).toContain('MEMO_TOO_LONG: title')
  }
  try {
    store.mustGet('Rio', 'missing')
    throw Error('expected failure')
  } catch (error) {
    expect((error as MemoFailure).detail).toMatchObject({ code: 'NOT_FOUND', field: 'id', id: 'missing' })
  }
  const s1 = store.add('Rio', { title: 's1 memo', sessionId: 's1' })
  try {
    store.mustGet('Rio', s1.id, 's2')
    throw Error('expected failure')
  } catch (error) {
    expect((error as MemoFailure).detail).toMatchObject({ code: 'WRONG_SESSION', field: 'id', id: s1.id })
  }
})

test('memo store reopens persisted data after restart', () => {
  const { file, store } = setup()
  const memo = store.add('Rio', { title: '重启后还在', notes: 'persist', sessionId: 's1' })
  const global = store.add('Rio', { title: '全局还在', scope: 'being' })
  store.close()
  const reopened = openMemoStore(file, () => 9_999)
  onTestFinished(() => reopened.close())
  expect(reopened.get('Rio', memo.id)).toMatchObject({ title: '重启后还在', notes: 'persist', scope: 'session', session_id: 's1' })
  expect(reopened.get('Rio', global.id)).toMatchObject({ scope: 'being', session_id: null })
  expect(reopened.active('Rio', 's1').map((entry) => entry.id)).toEqual([global.id, memo.id])
  expect(reopened.inspect('Rio', 's1').memos.map((entry) => entry.title)).toEqual(['全局还在', '重启后还在'])
  expect(reopened.inspect('Rio', 's1')).toMatchObject({ activeCount: 2, doneCount: 0 })
})

test('old memo databases migrate: non-empty session_id becomes session scope, empty/null becomes being scope', () => {
  const { dir } = setup()
  const file = join(dir, 'old.sqlite')
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE memos(
    id TEXT PRIMARY KEY, being TEXT NOT NULL, title TEXT NOT NULL, notes TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('todo','doing','done','archived')),
    priority INTEGER NOT NULL, due TEXT, tags TEXT NOT NULL, links TEXT NOT NULL,
    session_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    completed_at INTEGER) STRICT;`)
  old.exec(`INSERT INTO memos VALUES
    ('a','Rio','会话任务','notes','todo',2,null,'["pinned"]','[]','s1',1,1,null),
    ('b','Rio','空会话任务','','doing',3,null,'[]','[]',NULL,2,2,null),
    ('c','Rio','空串会话','','todo',3,null,'[]','[]','',3,3,null),
    ('d','Rio','空白会话','','done',3,null,'[]','[]','   ',4,4,4);`)
  old.close()
  const store = openMemoStore(file, () => 100)
  onTestFinished(() => store.close())
  expect(store.get('Rio', 'a')).toMatchObject({ scope: 'session', session_id: 's1', title: '会话任务', tags: ['pinned'] })
  expect(store.get('Rio', 'b')).toMatchObject({ scope: 'being', session_id: null, status: 'doing' })
  expect(store.get('Rio', 'c')).toMatchObject({ scope: 'being', session_id: null })
  expect(store.get('Rio', 'd')).toMatchObject({ scope: 'being', session_id: null, status: 'done', completed_at: 4 })
  expect(store.list('Rio', { session: 's1' }).map((memo) => memo.id)).toEqual(['a'])
  expect(store.list('Rio', { scope: 'being', status: 'all' }).map((memo) => memo.id).sort()).toEqual(['b', 'c', 'd'])
  const added = store.add('Rio', { title: '迁移后新任务', sessionId: 's2' })
  expect(added).toMatchObject({ scope: 'session', session_id: 's2' })
  store.close()
  // Reopening a migrated database is idempotent.
  const reopened = openMemoStore(file, () => 200)
  onTestFinished(() => reopened.close())
  expect(reopened.get('Rio', 'a')).toMatchObject({ scope: 'session', session_id: 's1' })
  expect(reopened.get('Rio', 'b')).toMatchObject({ scope: 'being', session_id: null })
  expect(reopened.get('Rio', added.id)).toMatchObject({ title: '迁移后新任务', scope: 'session', session_id: 's2' })
})

test('memo tools cover scoped CRUD, clear semantics, detailed errors, trace and isolation without approval', async () => {
  const { store } = setup()
  const events: { type: string; data: Record<string, unknown> }[] = []
  const provider = memoTools(store, 'Rio', (type, data) => events.push({ type, data }))
  const quiet = memoTools(store, 'Nova')
  expect(provider.tools.every((tool) => tool.write === false && tool.approval === false)).toBe(true)
  const call = async (p: ReturnType<typeof memoTools>, name: string, args: Record<string, unknown>, session = 's1') =>
    JSON.parse(String(await p.tools.find((tool) => tool.name === name)!.execute(args as any, ctx(session))))
  const errorOf = (result: any) => {
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({ code: expect.any(String), tool: expect.any(String), field: expect.any(String), message: expect.any(String), hint: expect.any(String) })
    expect(result.error.message.startsWith(`${result.error.code}: ${result.error.tool}.${result.error.field} `)).toBe(true)
    return result.error
  }
  const addTool = provider.tools.find((tool) => tool.name === 'memo.add')!
  const updateTool = provider.tools.find((tool) => tool.name === 'memo.update')!
  expect(addTool.fields).toEqual(['title', 'notes', 'scope', 'status', 'priority', 'due', 'tags', 'links', 'session_id'])
  expect(addTool.optional).toEqual(['title', 'notes', 'scope', 'status', 'priority', 'due', 'tags', 'links', 'session_id'])
  expect(updateTool.fields).toEqual(['id', 'title', 'notes', 'scope', 'status', 'priority', 'due', 'tags', 'links', 'session_id', 'clear'])
  expect(updateTool.optional).toEqual(['id', 'title', 'notes', 'scope', 'status', 'priority', 'due', 'tags', 'links', 'session_id', 'clear'])
  expect(updateTool.description).toContain('scope="being" explicitly promotes')
  expect(updateTool.description).toContain('session_id is bound to scope')
  expect(updateTool.description).toContain('notes="" clears notes')
  expect(updateTool.description).toContain('title="" is rejected')
  expect(updateTool.description).toContain('clear="notes,due"')
  expect(updateTool.description).toContain('MEMO_TOO_LONG')
  expect(provider.tools.find((tool) => tool.name === 'memo.list')!.description).toContain('scope="all" lists this session + being global')
  expect(provider.tools.find((tool) => tool.name === 'memo.search')!.description).toContain('never other sessions')
  expect(provider.tools.find((tool) => tool.name === 'memo.get')!.optional).toEqual(['id', 'session_id'])

  const added = await call(provider, 'memo.add', {
    title: '任务A', notes: '说明', status: '', priority: '1', due: '2027-02-01',
    tags: 'pinned,work', links: '["https://example.test/a"]', session_id: '',
  })
  expect(added).toMatchObject({ being: 'Rio', scope: 'session', session_id: 's1', title: '任务A', status: 'todo', priority: 1, tags: ['pinned', 'work'], links: ['https://example.test/a'] })
  const minimal = await call(provider, 'memo.add', { title: '任务B' })
  expect(minimal).toMatchObject({ scope: 'session', session_id: 's1', status: 'todo', priority: 3, notes: '', due: null, tags: [], links: [] })
  const shared = await call(provider, 'memo.add', { title: '全局任务', scope: 'being', session_id: 's1' })
  expect(shared).toMatchObject({ scope: 'being', session_id: null })
  const s2Memo = await call(provider, 'memo.add', { title: '会话2任务', notes: 'only s2' }, 's2')
  expect(s2Memo).toMatchObject({ scope: 'session', session_id: 's2' })

  // Default list/search only see current session; scope being/all add global but never another session.
  expect((await call(provider, 'memo.list', {})).memos.map((m: any) => m.id).sort()).toEqual([added.id, minimal.id].sort())
  expect((await call(provider, 'memo.list', { scope: 'being' })).memos.map((m: any) => m.id)).toEqual([shared.id])
  expect((await call(provider, 'memo.list', { scope: 'all' })).memos.map((m: any) => m.id).sort()).toEqual([added.id, minimal.id, shared.id].sort())
  expect((await call(provider, 'memo.list', { scope: 'all' }, 's2')).memos.map((m: any) => m.id).sort()).toEqual([shared.id, s2Memo.id].sort())
  expect((await call(provider, 'memo.search', { query: '任务' })).memos.map((m: any) => m.id).sort()).toEqual([added.id, minimal.id].sort())
  expect((await call(provider, 'memo.search', { query: '全局', scope: 'being' })).memos.map((m: any) => m.id)).toEqual([shared.id])
  expect((await call(provider, 'memo.search', { query: '任务', scope: 'all' })).memos.map((m: any) => m.id).sort()).toEqual([added.id, minimal.id, shared.id].sort())
  expect((await call(provider, 'memo.search', { query: 'only s2' })).count).toBe(0)
  expect((await call(provider, 'memo.search', { query: 'only s2', scope: 'all' })).count).toBe(0)
  expect((await call(provider, 'memo.get', { id: added.id })).title).toBe('任务A')
  expect((await call(provider, 'memo.get', { id: shared.id }, 's2')).scope).toBe('being')

  // Update only id + notes works; scope/session semantics are explicit.
  const notesOnly = await call(provider, 'memo.update', { id: added.id, notes: '说明2' })
  expect(notesOnly).toMatchObject({ title: '任务A', notes: '说明2', scope: 'session', session_id: 's1' })
  expect(await call(provider, 'memo.update', { id: added.id, notes: '' })).toMatchObject({ notes: '', title: '任务A' })
  expect(await call(provider, 'memo.update', {
    id: added.id, title: '任务A2', notes: '说明3', status: 'todo', priority: '2', due: 'clear', tags: '["work"]', links: 'clear', session_id: '',
  })).toMatchObject({ title: '任务A2', notes: '说明3', priority: 2, due: null, tags: ['work'], links: [], scope: 'session', session_id: 's1' })
  expect(await call(provider, 'memo.update', {
    id: added.id, due: '2027-03-01', tags: 'a,b', links: '["https://x"]', notes: 'n', session_id: 's1',
  })).toMatchObject({ due: '2027-03-01', tags: ['a', 'b'], links: ['https://x'], notes: 'n' })
  expect(await call(provider, 'memo.update', { id: added.id, clear: ['notes', 'due', 'tags', 'links'] })).toMatchObject({ title: '任务A2', notes: '', due: null, tags: [], links: [] })
  expect(await call(provider, 'memo.update', { id: added.id, due: '2027-04-01', tags: '["a"]', links: '["https://y"]', notes: 'keep' })).toMatchObject({ due: '2027-04-01', tags: ['a'], links: ['https://y'], notes: 'keep' })
  expect(await call(provider, 'memo.update', { id: added.id, clear: 'notes,due' })).toMatchObject({ notes: '', due: null, tags: ['a'], links: ['https://y'] })
  expect(await call(provider, 'memo.update', { id: added.id, clear: '["tags","links"]' })).toMatchObject({ tags: [], links: [] })
  expect(await call(provider, 'memo.update', { id: added.id, tags: '', links: [] })).toMatchObject({ tags: [], links: [] })
  expect(await call(provider, 'memo.update', { id: added.id, status: '', priority: '', due: '', session_id: '' })).toMatchObject({ status: 'todo', priority: 2, due: null, scope: 'session', session_id: 's1' })
  expect(await call(provider, 'memo.update', { id: added.id, clear: '' })).toMatchObject({ title: '任务A2' })
  expect(await call(provider, 'memo.update', { id: added.id, clear: '[]' })).toMatchObject({ title: '任务A2' })
  expect(await call(provider, 'memo.update', { id: added.id, tags: ['array', 'tags'] })).toMatchObject({ tags: ['array', 'tags'] })
  expect(await call(provider, 'memo.update', { id: added.id, tags: 'clear', links: 'clear' })).toMatchObject({ tags: [], links: [] })

  // Cross-session reads/writes are rejected; global memos are visible everywhere.
  for (const tool of ['memo.get', 'memo.done', 'memo.archive', 'memo.restore', 'memo.remove'])
    expect(errorOf(await call(provider, tool, { id: s2Memo.id }))).toMatchObject({ code: 'WRONG_SESSION', tool, field: 'id', id: s2Memo.id })
  expect(errorOf(await call(provider, 'memo.update', { id: s2Memo.id, notes: 'x' }))).toMatchObject({ code: 'WRONG_SESSION', tool: 'memo.update', field: 'id', id: s2Memo.id })
  expect(store.get('Rio', s2Memo.id)).toMatchObject({ notes: 'only s2' })
  for (const [tool, args] of [
    ['memo.add', { title: 'bad', session_id: 's2' }],
    ['memo.add', { title: 'bad', scope: 'being', session_id: 's2' }],
    ['memo.list', { session_id: 's2' }],
    ['memo.search', { query: 'x', session_id: 's2' }],
    ['memo.get', { id: added.id, session_id: 's2' }],
    ['memo.update', { id: added.id, notes: 'x', session_id: 's2' }],
    ['memo.update', { id: added.id, scope: 'being', session_id: 's2' }],
    ['memo.done', { id: added.id, session_id: 's2' }],
    ['memo.archive', { id: added.id, session_id: 's2' }],
    ['memo.restore', { id: added.id, session_id: 's2' }],
    ['memo.remove', { id: added.id, session_id: 's2' }],
  ] as const) {
    expect(errorOf(await call(provider, tool, args as any))).toMatchObject({ code: 'WRONG_SESSION', tool, field: 'session_id', received: 's2' })
  }
  for (const [tool, args] of [
    ['memo.add', { title: 'bad', session_id: 'clear' }],
    ['memo.list', { session_id: 'clear' }],
    ['memo.search', { query: 'x', session_id: 'clear' }],
    ['memo.get', { id: added.id, session_id: 'clear' }],
    ['memo.update', { id: added.id, session_id: 'clear' }],
    ['memo.done', { id: added.id, session_id: 'clear' }],
  ] as const) {
    expect(errorOf(await call(provider, tool, args as any))).toMatchObject({ code: 'INVALID_ARGUMENTS', tool, field: 'session_id', received: 'clear' })
  }

  // Scope transitions through memo.update.
  const promoted = await call(provider, 'memo.update', { id: added.id, scope: 'being' })
  expect(promoted).toMatchObject({ scope: 'being', session_id: null })
  expect((await call(provider, 'memo.get', { id: added.id }, 's2')).scope).toBe('being')
  expect((await call(provider, 'memo.list', {})).memos.map((m: any) => m.id)).toEqual([minimal.id])
  expect((await call(provider, 'memo.list', { scope: 'being' })).memos.map((m: any) => m.id).sort()).toEqual([shared.id, added.id].sort())
  const bound = await call(provider, 'memo.update', { id: added.id, scope: 'session' }, 's2')
  expect(bound).toMatchObject({ scope: 'session', session_id: 's2' })
  expect(errorOf(await call(provider, 'memo.get', { id: added.id }))).toMatchObject({ code: 'WRONG_SESSION' })
  expect((await call(provider, 'memo.get', { id: added.id }, 's2')).title).toBe('任务A2')
  expect(await call(provider, 'memo.update', { id: shared.id, scope: 'session', session_id: '' }, 's2')).toMatchObject({ scope: 'session', session_id: 's2' })
  expect(await call(provider, 'memo.update', { id: shared.id, scope: 'being' }, 's2')).toMatchObject({ scope: 'being', session_id: null })
  expect(await call(provider, 'memo.update', { id: shared.id, session_id: 's2' }, 's2')).toMatchObject({ scope: 'being', session_id: null })
  expect(await call(provider, 'memo.done', { id: shared.id }, 's2')).toMatchObject({ scope: 'being', status: 'done' })
  expect(await call(provider, 'memo.restore', { id: shared.id }, 's1')).toMatchObject({ status: 'todo' })

  // Detailed errors keep the stored memo unchanged.
  const before = store.get('Rio', added.id)
  const titleEmpty = errorOf(await call(provider, 'memo.update', { id: added.id, title: '' }, 's2'))
  expect(titleEmpty).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'title', received: '' })
  expect(titleEmpty.message).toContain('memo.update.title must not be empty')
  const titleLong = errorOf(await call(provider, 'memo.update', { id: added.id, title: 'x'.repeat(201) }, 's2'))
  expect(titleLong).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title', length: 201, limit: 200 })
  const notesLong = errorOf(await call(provider, 'memo.update', { id: added.id, notes: '中'.repeat(201) }, 's2'))
  expect(notesLong).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'notes', length: 201, limit: 200 })
  const combinedLong = errorOf(await call(provider, 'memo.update', { id: added.id, title: '中'.repeat(100), notes: '😀'.repeat(101) }, 's2'))
  expect(combinedLong).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title+notes', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, status: 'bad' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'status', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, priority: '9' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'priority', received: '9' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, due: 'bad' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'due', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, scope: 'bad' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'scope', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, tags: '["bad",1]' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'tags', received: 'number' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, links: 'a'.repeat(513) }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'links', limit: 512, length: 513 })
  const clearSession = errorOf(await call(provider, 'memo.update', { id: added.id, clear: 'session_id' }, 's2'))
  expect(clearSession).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'session_id' })
  expect(clearSession.hint).toContain('scope:"being"')
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: 'title' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'title' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: '[bad' }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: '[bad' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: [1] }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'number' })
  expect(errorOf(await call(provider, 'memo.update', { id: added.id, clear: 42 }, 's2'))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'clear', received: 'number' })
  expect(errorOf(await call(provider, 'memo.update', { id: 'missing', notes: 'x' }, 's2'))).toMatchObject({ code: 'NOT_FOUND', field: 'id', id: 'missing' })
  expect(store.get('Rio', added.id)).toEqual(before)

  // Nova cannot see Rio's memo; quiet tools have no trace callback.
  const nova = await call(quiet, 'memo.add', { title: 'Nova任务' })
  expect(nova.being).toBe('Nova')
  expect((await call(quiet, 'memo.list', {})).memos.map((m: any) => m.id)).toEqual([nova.id])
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
  expect(errorOf(await call(provider, 'memo.add', { title: 42 }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'title', received: 'number' })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x'.repeat(201) }))).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', notes: 'x'.repeat(201) }))).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'notes', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x'.repeat(100), notes: 'y'.repeat(101) }))).toMatchObject({ code: 'MEMO_TOO_LONG', field: 'title+notes', length: 201, limit: 200 })
  expect(errorOf(await call(provider, 'memo.add', { title: 'x', scope: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'scope', received: 'bad' })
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
  expect(errorOf(await call(provider, 'memo.list', { scope: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'scope', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.list', { status: '', tag: '', limit: 'x' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'limit', received: 'x' })
  expect(errorOf(await call(provider, 'memo.search', { query: '', status: '', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'query', received: '' })
  expect(errorOf(await call(provider, 'memo.search', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'query', received: '' })
  expect(errorOf(await call(provider, 'memo.search', { query: 'q'.repeat(101), status: '', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'query', limit: 100, length: 101 })
  expect(errorOf(await call(provider, 'memo.search', { query: 'x', status: 'bad', limit: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'status', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.search', { query: 'x', status: '', limit: 'x' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'limit', received: 'x' })
  expect(errorOf(await call(provider, 'memo.search', { query: 'x', scope: 'bad' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'scope', received: 'bad' })
  expect(errorOf(await call(provider, 'memo.get', { id: '' }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', received: '' })
  expect(errorOf(await call(provider, 'memo.get', { id: 'i'.repeat(201) }))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', limit: 200, length: 201 })
  for (const tool of ['memo.done', 'memo.archive', 'memo.restore', 'memo.remove'])
    expect(errorOf(await call(provider, tool, { id: 'missing' }))).toMatchObject({ code: 'NOT_FOUND', field: 'id', id: 'missing' })
  expect(errorOf(await call(provider, 'memo.update', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', received: '' })
  expect(errorOf(await call(provider, 'memo.done', {}))).toMatchObject({ code: 'INVALID_ARGUMENTS', field: 'id', received: '' })
  expect((await call(provider, 'memo.list', {})).count).toBeGreaterThan(0)
  await expect(call(provider, 'memo.done', { id: minimal.id })).resolves.toMatchObject({ status: 'done' })
  await expect(call(provider, 'memo.restore', { id: minimal.id })).resolves.toMatchObject({ status: 'todo' })
  expect(MEMO_POLICY).toContain('scope:"being"')
  expect(MEMO_POLICY).toContain('session-scoped by default')

  // Unexpected errors are converted into a structured tool result instead of a generic failure.
  const broken = { ...store, add() { throw Error('boom') } } as any
  const brokenTools = memoTools(broken, 'Rio')
  expect(await call(brokenTools, 'memo.add', { title: 'x' })).toMatchObject({
    ok: false,
    error: { code: 'TOOL_FAILED', tool: 'memo.add', field: 'request', message: expect.stringContaining('memo.add.request Error: boom'), hint: expect.any(String) },
  })
})

test('memo content limit is 200 Unicode code points across title and notes', () => {
  const { store } = setup()
  const emoji = '😀'.repeat(100)
  const chinese = '中'.repeat(100)
  const exact = store.add('Rio', { title: emoji, notes: chinese, sessionId: 's1' })
  expect([...exact.title].length).toBe(100)
  expect([...exact.notes].length).toBe(100)
  expect([...exact.title].length + [...exact.notes].length).toBe(200)
  const titleOnly = store.add('Rio', { title: '😀'.repeat(200), sessionId: 's1' })
  expect([...titleOnly.title].length).toBe(200)
  expect(() => store.add('Rio', { title: emoji, notes: chinese + 'x', sessionId: 's1' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: '😀'.repeat(201), sessionId: 's1' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: '中'.repeat(201), sessionId: 's1' })).toThrow('MEMO_TOO_LONG')
  expect(() => store.add('Rio', { title: 'x', notes: '中'.repeat(200), sessionId: 's1' })).toThrow('MEMO_TOO_LONG')
  expect(store.list('Rio', { status: 'all', session: 's1' })).toHaveLength(2)
  expect(() => store.update('Rio', exact.id, { notes: chinese + 'y' }, 's1')).toThrow('MEMO_TOO_LONG')
  expect(() => store.update('Rio', exact.id, { title: emoji + 'z' }, 's1')).toThrow('MEMO_TOO_LONG')
  expect(store.get('Rio', exact.id)).toMatchObject({ title: emoji, notes: chinese })
  const updated = store.update('Rio', exact.id, { notes: '中'.repeat(100) }, 's1')
  expect([...updated.notes].length).toBe(100)
  const cleared = store.update('Rio', exact.id, { notes: '' }, 's1')
  expect(cleared.notes).toBe('')
  const long = memoLine({ ...exact, title: '中'.repeat(200), due: '2027-01-02', tags: ['pinned'] })
  expect([...long].length).toBeLessThanOrEqual(200)
  expect(long.endsWith('…')).toBe(true)
  expect([...memoLine(exact)].length).toBeLessThanOrEqual(200)
})

test('memo tools return MEMO_TOO_LONG details on add and update without writing', async () => {
  const { store } = setup()
  const provider = memoTools(store, 'Rio')
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String(await provider.tools.find((tool) => tool.name === name)!.execute(args as any, ctx())))
  const added = await call('memo.add', { title: '😀'.repeat(100), notes: '中'.repeat(100) })
  expect([...added.title].length + [...added.notes].length).toBe(200)
  expect(await call('memo.add', { title: '😀'.repeat(100), notes: '中'.repeat(101) })).toMatchObject({
    ok: false, error: { code: 'MEMO_TOO_LONG', tool: 'memo.add', field: 'title+notes', length: 201, limit: 200 },
  })
  expect(await call('memo.update', { id: added.id, notes: '中'.repeat(101) })).toMatchObject({
    ok: false, error: { code: 'MEMO_TOO_LONG', tool: 'memo.update', field: 'title+notes', length: 201, limit: 200 },
  })
  expect(store.get('Rio', added.id)).toMatchObject({ title: '😀'.repeat(100), notes: '中'.repeat(100) })
})

test('real runtime model tool calls update only id+notes, reject cross-session and return detailed errors in history', async () => {
  const dir = setup().dir
  const identity = { name: 'Rio', gender: '', persona: 'reader' }
  const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  const existing = library.memo.add('Rio', { title: '旧任务', notes: 'old SHA', sessionId: 's1' })
  const second = library.memo.add('Rio', { title: '第二', notes: 'clear me', tags: ['a', 'b'], sessionId: 's1' })
  const other = library.memo.add('Rio', { title: '其他会话', notes: 'hidden', sessionId: 's2' })
  library.close()
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(toolCall('c1', 'memo_update', { id: existing.id, notes: 'new SHA' }))
    .mockResolvedValueOnce(toolCall('c2', 'memo_update', { id: existing.id, title: '' }))
    .mockResolvedValueOnce(toolCall('c3', 'memo_update', { id: existing.id, notes: 'x'.repeat(201) }))
    .mockResolvedValueOnce(toolCall('c4', 'memo_update', { id: second.id, clear: ['notes', 'tags'] }))
    .mockResolvedValueOnce(toolCall('c5', 'memo_update', { id: other.id, notes: 'hack' }))
    .mockResolvedValueOnce(answer('updated'))
  const rt = client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport)
  try {
    await rt.submit({ name: 'Rio', session: 's1', id: 't1', identity, model, cwd: dir, message: 'update notes' })
    expect(rt.read({ name: 'Rio', session: 's1', id: 't1' }, 0)?.reply).toMatchObject({ type: 'done', output: 'updated' })
    const reopened = client.openLibrary(dir, {}, dir)
    try {
      expect(reopened.memo.get('Rio', existing.id)).toMatchObject({ title: '旧任务', notes: 'new SHA', scope: 'session', session_id: 's1' })
      expect(reopened.memo.get('Rio', second.id)).toMatchObject({ title: '第二', notes: '', tags: [] })
      expect(reopened.memo.get('Rio', other.id)).toMatchObject({ title: '其他会话', notes: 'hidden' })
    } finally {
      reopened.close()
    }
    const bodies = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies).toHaveLength(6)
    const lastToolResult = (body: (typeof bodies)[number]) => {
      const messages = body.messages as { role: string; content?: string }[]
      return JSON.parse(String(messages.filter((message) => message.role === 'tool').at(-1)!.content))
    }
    expect(lastToolResult(bodies[1])).toMatchObject({ title: '旧任务', notes: 'new SHA' })
    expect(lastToolResult(bodies[2])).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS', tool: 'memo.update', field: 'title',
        message: 'INVALID_ARGUMENTS: memo.update.title must not be empty', received: '',
        hint: expect.stringContaining('Omit title to keep the current title'),
      },
    })
    expect(lastToolResult(bodies[3])).toMatchObject({
      ok: false,
      error: {
        code: 'MEMO_TOO_LONG', tool: 'memo.update', field: 'notes', limit: 200, length: 201,
        message: 'MEMO_TOO_LONG: memo.update.notes must be at most 200 Unicode code points (got 201)',
        hint: expect.stringContaining('Use notes:"" to clear notes'),
      },
    })
    expect(lastToolResult(bodies[4])).toMatchObject({ id: second.id, notes: '', tags: [], title: '第二' })
    expect(lastToolResult(bodies[5])).toMatchObject({
      ok: false,
      error: { code: 'WRONG_SESSION', tool: 'memo.update', field: 'id', id: other.id },
    })
  } finally {
    await rt.close()
  }
})

test('real runtime system prompt and inspect only include current session plus being-global memos', async () => {
  const dir = setup().dir
  const identity = { name: 'Rio', gender: '', persona: 'reader' }
  const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
  const library = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  const s1 = library.memo.add('Rio', { title: 'S1专属', sessionId: 's1' })
  const s2 = library.memo.add('Rio', { title: 'S2专属', sessionId: 's2' })
  const global = library.memo.add('Rio', { title: '全局共享', scope: 'being', tags: ['pinned'] })
  library.close()
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(answer('s1 reply')).mockResolvedValueOnce(answer('s2 reply'))
  const rt = client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport)
  try {
    await rt.submit({ name: 'Rio', session: 's1', id: 't1', identity, model, cwd: dir, message: 'hi s1' })
    const first = JSON.parse(String(transport.mock.calls[0]?.[1]?.body))
    const system1 = String(first.messages[0].content)
    expect(system1).toContain('S1专属')
    expect(system1).toContain('全局共享')
    expect(system1).toContain('[being]')
    expect(system1).not.toContain('S2专属')
    await rt.submit({ name: 'Rio', session: 's2', id: 't2', identity, model, cwd: dir, message: 'hi s2' })
    const second = JSON.parse(String(transport.mock.calls[1]?.[1]?.body))
    const system2 = String(second.messages[0].content)
    expect(system2).toContain('S2专属')
    expect(system2).toContain('全局共享')
    expect(system2).not.toContain('S1专属')
  } finally {
    await rt.close()
  }
  const inspectLib = client.openLibrary(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, dir)
  try {
    const p = inspectLib.open(identity, { ...model, transport: vi.fn<typeof fetch>() })
    const view1 = p.inspect('s1')
    expect(view1.memos.map((memo: any) => memo.title).sort()).toEqual(['S1专属', '全局共享'].sort())
    expect(view1).toMatchObject({ activeCount: 2, doneCount: 0 })
    const view2 = p.inspect('s2')
    expect(view2.memos.map((memo: any) => memo.title).sort()).toEqual(['S2专属', '全局共享'].sort())
    expect(view2).toMatchObject({ activeCount: 2, doneCount: 0 })
    expect(view1).not.toHaveProperty('publicState')
    expect(JSON.stringify(view1)).not.toContain('S2专属')
    void s1; void s2; void global
  } finally {
    inspectLib.close()
  }
})

test('inspect returns scoped active memo summary with counts and Being isolation', () => {
  const { store } = setup()
  expect(store.inspect('Rio', 's1')).toEqual({ memos: [], activeCount: 0, doneCount: 0 })
  const pinned = store.add('Rio', { title: '置顶任务', notes: '备注', priority: 5, due: '2027-01-05', tags: ['pinned'], sessionId: 'group:g1' })
  const urgent = store.add('Rio', { title: '高优先', priority: 1, due: '2027-01-03', sessionId: 'group:g1' })
  for (let i = 0; i < 12; i++) store.add('Rio', { title: '普通' + i, priority: 3, sessionId: 'group:g1' })
  store.add('Rio', { title: '完成1', status: 'done', sessionId: 'group:g1' })
  store.add('Rio', { title: '完成2', status: 'done', sessionId: 'group:g1' })
  store.add('Rio', { title: '归档', status: 'archived', sessionId: 'group:g1' })
  store.add('Rio', { title: '别的会话', sessionId: 's2' })
  const global = store.add('Rio', { title: '全局', scope: 'being', priority: 2 })
  store.add('Nova', { title: '别人的', sessionId: 'group:g1' })
  const view = store.inspect('Rio', 'group:g1')
  expect(view.activeCount).toBe(15)
  expect(view.doneCount).toBe(2)
  expect(view.memos).toHaveLength(12)
  expect(view.memos[0]).toMatchObject({ id: pinned.id, title: '置顶任务', notes: '备注', status: 'todo', priority: 5, due: '2027-01-05', tags: ['pinned'], session_id: 'group:g1' })
  expect(view.memos.map((memo) => memo.id)).toContain(global.id)
  expect(JSON.stringify(view)).not.toContain('别的会话')
  expect(JSON.stringify(view)).not.toContain('别人的')
  expect(JSON.stringify(view)).not.toContain('归档')
  expect(JSON.stringify(view)).not.toContain('完成1')
  store.done('Rio', urgent.id, 'group:g1')
  store.archive('Rio', pinned.id, 'group:g1')
  const next = store.inspect('Rio', 'group:g1')
  expect(next.activeCount).toBe(13)
  expect(next.doneCount).toBe(3)
  expect(next.memos.map((memo) => memo.id)).not.toContain(urgent.id)
  expect(next.memos.map((memo) => memo.id)).not.toContain(pinned.id)
  expect(store.inspect('Nova', 'group:g1')).toMatchObject({ activeCount: 1, doneCount: 0 })
  expect(() => store.inspect('Rio', '')).toThrow('INVALID_ARGUMENTS')
})

test('inspect stays consistent during rapid memo CRUD', () => {
  const { store } = setup()
  for (let i = 0; i < 30; i++) {
    const added = store.add('Rio', { title: 'rapid' + i, priority: (i % 5) + 1, sessionId: 's1' })
    const snapshot = store.inspect('Rio', 's1')
    expect(snapshot.memos.length).toBe(Math.min(12, snapshot.activeCount))
    if (snapshot.activeCount <= 12) expect(snapshot.memos.some((memo) => memo.id === added.id)).toBe(true)
    if (i % 3 === 0) store.update('Rio', added.id, { status: 'doing', notes: 'working' }, 's1')
    if (i % 2 === 0) store.done('Rio', added.id, 's1')
  }
  const final = store.inspect('Rio', 's1')
  expect(final.activeCount).toBe(15)
  expect(final.doneCount).toBe(15)
  expect(final.memos).toHaveLength(12)
})

test('two sessions interleaving add/update/done never cross or overwrite', () => {
  const { store } = setup()
  const a: string[] = []
  const b: string[] = []
  for (let i = 0; i < 20; i++) {
    a.push(store.add('Rio', { title: 'A' + i, notes: 'a', sessionId: 's1' }).id)
    b.push(store.add('Rio', { title: 'B' + i, notes: 'b', sessionId: 's2' }).id)
    store.update('Rio', a[i]!, { notes: 'a' + i }, 's1')
    store.update('Rio', b[i]!, { notes: 'b' + i }, 's2')
    if (i % 2 === 0) store.done('Rio', a[i]!, 's1')
    if (i % 3 === 0) store.done('Rio', b[i]!, 's2')
  }
  for (let i = 0; i < 20; i++) {
    expect(store.get('Rio', a[i]!)).toMatchObject({ title: 'A' + i, notes: 'a' + i, session_id: 's1' })
    expect(store.get('Rio', b[i]!)).toMatchObject({ title: 'B' + i, notes: 'b' + i, session_id: 's2' })
    expect(() => store.mustGet('Rio', a[i]!, 's2')).toThrow('WRONG_SESSION')
    expect(() => store.mustGet('Rio', b[i]!, 's1')).toThrow('WRONG_SESSION')
  }
  expect(store.inspect('Rio', 's1').activeCount).toBe(10)
  expect(store.inspect('Rio', 's1').doneCount).toBe(10)
  expect(store.inspect('Rio', 's2').activeCount).toBe(13)
  expect(store.inspect('Rio', 's2').doneCount).toBe(7)
})
