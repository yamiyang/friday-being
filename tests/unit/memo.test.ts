import { expect, test, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMemoStore, memoLine, memoTools, MEMO_POLICY } from '../../packages/being/src/memo.js'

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

  // Invalid fields
  expect(() => store.add('Rio', { title: '' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: undefined as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.list('Rio', { tag: 't'.repeat(33) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.search('Rio', 'q'.repeat(101))).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', notes: 'n'.repeat(4001) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', status: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: 0 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', priority: 2.5 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 'tomorrow' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', due: 'd'.repeat(65) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: Array(21).fill('a') })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: [''] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: ['a'.repeat(33)] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', tags: [1 as any] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', links: ['a'.repeat(513)] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', sessionId: 's'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { title: '' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { status: 'bad' as any })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { priority: 9 })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { due: 'bad' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { tags: [1 as any] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { links: [''] })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', c.id, { sessionId: 's'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', 'missing', {})).toThrow('NOT_FOUND')
  expect(store.add('Rio', { title: '日期格式', due: '2027-01-02T10:20:30Z' }).due).toBe('2027-01-02T10:20:30Z')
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

test('memo tools cover CRUD, validation, trace and Being isolation without approval', async () => {
  const { store } = setup()
  const events: { type: string; data: Record<string, unknown> }[] = []
  const provider = memoTools(store, 'Rio', (type, data) => events.push({ type, data }))
  const quiet = memoTools(store, 'Nova')
  expect(provider.tools.every((tool) => tool.write === false && tool.approval === false)).toBe(true)
  const call = async (p: ReturnType<typeof memoTools>, name: string, args: Record<string, string>) =>
    JSON.parse(String(await p.tools.find((tool) => tool.name === name)!.execute(args as any, ctx)))
  const fields = (p: ReturnType<typeof memoTools>, name: string) =>
    p.tools.find((tool) => tool.name === name)!.fields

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
  const minimal = await call(provider, 'memo.add', {
    title: '任务B', notes: '', status: 'doing', priority: '', due: '', tags: '', links: '', session_id: 'desk',
  })
  expect(minimal).toMatchObject({ status: 'doing', priority: 3, due: null, tags: [], links: [], session_id: 'desk' })
  const list = await call(provider, 'memo.list', { status: '', tag: '', limit: '' })
  expect(list.count).toBe(2)
  expect((await call(provider, 'memo.list', { status: 'all', tag: 'pinned', limit: '1' })).memos.map((m: any) => m.id)).toEqual([added.id])
  expect((await call(provider, 'memo.get', { id: added.id })).title).toBe('任务A')
  const updated = await call(provider, 'memo.update', {
    id: added.id,
    title: '任务A2',
    notes: '说明2',
    status: 'todo',
    priority: '2',
    due: 'clear',
    tags: '["work"]',
    links: 'clear',
    session_id: 'clear',
  })
  expect(updated).toMatchObject({ title: '任务A2', notes: '说明2', priority: 2, due: null, tags: ['work'], links: [], session_id: null })
  expect((await call(provider, 'memo.update', {
    id: added.id, title: '', notes: '', status: '', priority: '', due: '', tags: '', links: '', session_id: '',
  })).title).toBe('任务A2')
  expect(await call(provider, 'memo.update', {
    id: added.id, title: '', notes: '', status: '', priority: '', due: '2027-03-01', tags: '', links: '', session_id: 'desk',
  })).toMatchObject({ due: '2027-03-01', session_id: 'desk' })
  expect((await call(provider, 'memo.search', { query: '说明2', status: '', limit: '10' })).count).toBe(1)
  expect((await call(provider, 'memo.search', { query: '任务B', status: 'active', limit: '' })).count).toBe(1)
  expect((await call(provider, 'memo.done', { id: added.id })).status).toBe('done')
  expect((await call(provider, 'memo.archive', { id: added.id })).status).toBe('archived')
  expect((await call(provider, 'memo.restore', { id: added.id })).status).toBe('todo')
  expect((await call(provider, 'memo.remove', { id: added.id })).removed.id).toBe(added.id)
  expect(events.map((event) => event.type)).toEqual([
    'memo.add', 'memo.add', 'memo.update', 'memo.update', 'memo.update', 'memo.done', 'memo.archive', 'memo.restore', 'memo.remove',
  ])

  // Nova cannot see Rio's memo; quiet tools have no trace callback.
  const nova = await call(quiet, 'memo.add', {
    title: 'Nova任务', notes: '', status: '', priority: '', due: '', tags: '', links: '', session_id: '',
  })
  expect(nova.being).toBe('Nova')
  expect((await call(quiet, 'memo.list', { status: '', tag: '', limit: '' })).memos.map((m: any) => m.id)).toEqual([nova.id])
  await expect(call(provider, 'memo.get', { id: nova.id })).rejects.toThrow('NOT_FOUND')
  // Rapid sequential CRUD calls stay isolated and consistent.
  for (let i = 0; i < 10; i++) {
    const loop = await call(quiet, 'memo.add', {
      title: 'loop' + i, notes: '', status: '', priority: '', due: '', tags: '', links: '', session_id: '',
    })
    await call(quiet, 'memo.update', {
      id: loop.id, title: 'loop' + i + 'b', notes: '', status: 'doing', priority: '2', due: '', tags: '', links: '', session_id: '',
    })
    await call(quiet, 'memo.done', { id: loop.id })
  }
  expect((await call(quiet, 'memo.list', { status: 'done', tag: '', limit: '50' })).count).toBe(10)

  // Tool argument validation branches
  const addFields = (title: string, extra: Partial<Record<string, string>> = {}) => ({
    title, notes: '', status: '', priority: '', due: '', tags: '', links: '', session_id: '', ...extra,
  })
  await expect(call(provider, 'memo.add', addFields(''))).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.add', addFields('x', { priority: '9' }))).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.add', addFields('x', { status: 'bad' }))).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.add', addFields('x', { tags: '["bad",1]' }))).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.add', addFields('x', { tags: '[bad' }))).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.add', addFields('x', { due: 'bad' }))).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.list', { status: 'bad', tag: '', limit: '' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.list', { status: '', tag: '', limit: 'x' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.search', { query: 'x', status: 'bad', limit: '' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.update', {
    id: minimal.id, title: 'x', notes: '', status: 'bad', priority: '', due: '', tags: '', links: '', session_id: '',
  })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.get', { id: '' })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call(provider, 'memo.done', { id: minimal.id })).resolves.toMatchObject({ status: 'done' })
  await expect(call(provider, 'memo.restore', { id: minimal.id })).resolves.toMatchObject({ status: 'todo' })
  // Every field declared by a tool is a string name; add/update have the full optional field sets.
  expect(fields(provider, 'memo.add')).toHaveLength(8)
  expect(fields(provider, 'memo.update')).toHaveLength(9)
  expect(MEMO_POLICY).toContain('memo.add')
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
  expect(() => store.add('Rio', { title: emoji, notes: chinese + 'x' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: '😀'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: '中'.repeat(201) })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.add('Rio', { title: 'x', notes: '中'.repeat(200) })).toThrow('INVALID_ARGUMENTS')
  // Rejected writes do not persist.
  expect(store.list('Rio', { status: 'all' })).toHaveLength(2)
  // Update validates the combined final title + notes and leaves the stored memo unchanged.
  expect(() => store.update('Rio', exact.id, { notes: chinese + 'y' })).toThrow('INVALID_ARGUMENTS')
  expect(() => store.update('Rio', exact.id, { title: emoji + 'z' })).toThrow('INVALID_ARGUMENTS')
  expect(store.get('Rio', exact.id)).toMatchObject({ title: emoji, notes: chinese })
  const updated = store.update('Rio', exact.id, { notes: '中'.repeat(100) })
  expect([...updated.notes].length).toBe(100)
  const cleared = store.update('Rio', exact.id, { notes: '' })
  expect(cleared.notes).toBe('')
  // Active summary line is clipped to at most 200 code points even with due/session prefixes.
  const long = memoLine({
    ...exact,
    title: '中'.repeat(200),
    due: '2027-01-02',
    session_id: 'session-long',
    tags: ['pinned'],
  })
  expect([...long].length).toBeLessThanOrEqual(200)
  expect(long.endsWith('…')).toBe(true)
  const short = memoLine(exact)
  expect([...short].length).toBeLessThanOrEqual(200)
})

test('memo tools reject title+notes over 200 code points on add and update', async () => {
  const { store } = setup()
  const provider = memoTools(store, 'Rio')
  const call = async (name: string, args: Record<string, string>) =>
    JSON.parse(String(await provider.tools.find((tool) => tool.name === name)!.execute(args as any, ctx)))
  const added = await call('memo.add', {
    title: '😀'.repeat(100), notes: '中'.repeat(100), status: '', priority: '', due: '', tags: '', links: '', session_id: '',
  })
  expect([...added.title].length + [...added.notes].length).toBe(200)
  await expect(call('memo.add', {
    title: '😀'.repeat(100), notes: '中'.repeat(101), status: '', priority: '', due: '', tags: '', links: '', session_id: '',
  })).rejects.toThrow('INVALID_ARGUMENTS')
  await expect(call('memo.update', {
    id: added.id, title: '', notes: '中'.repeat(101), status: '', priority: '', due: '', tags: '', links: '', session_id: '',
  })).rejects.toThrow('INVALID_ARGUMENTS')
  expect(store.get('Rio', added.id)).toMatchObject({ title: '😀'.repeat(100), notes: '中'.repeat(100) })
})


test('inspect returns active memo summary snapshot with counts and Being isolation', () => {
  const { store } = setup()
  expect(store.inspect('Rio')).toEqual({ memos: [], activeCount: 0, doneCount: 0 })
  const pinned = store.add('Rio', {
    title: '置顶任务', notes: '备注', priority: 5, due: '2027-01-05', tags: ['pinned'], sessionId: 'group:g1',
  })
  const urgent = store.add('Rio', { title: '高优先', priority: 1, due: '2027-01-03' })
  for (let i = 0; i < 12; i++) store.add('Rio', { title: '普通' + i, priority: 3 })
  const done1 = store.add('Rio', { title: '完成1', status: 'done' })
  const done2 = store.add('Rio', { title: '完成2', status: 'done' })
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
  void done1
  void done2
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
