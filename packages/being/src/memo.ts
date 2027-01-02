import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ToolFailure, type ToolProvider } from '@kinyo/harness'

export type MemoStatus = 'todo' | 'doing' | 'done' | 'archived'
export interface Memo {
  id: string
  being: string
  title: string
  notes: string
  status: MemoStatus
  priority: number
  due: string | null
  tags: string[]
  links: string[]
  session_id: string | null
  created_at: number
  updated_at: number
  completed_at: number | null
}
export interface MemoInput {
  title: string
  notes?: string
  status?: MemoStatus
  priority?: number
  due?: string | null
  tags?: string[]
  links?: string[]
  sessionId?: string | null
}
export interface MemoPatch {
  title?: string
  notes?: string
  status?: MemoStatus
  priority?: number
  due?: string | null
  tags?: string[]
  links?: string[]
  sessionId?: string | null
}
export interface MemoQuery {
  status?: MemoStatus | 'active' | 'all'
  tag?: string
  limit?: number
}

const STATUSES: readonly MemoStatus[] = ['todo', 'doing', 'done', 'archived']
const DUE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u

export const MEMO_POLICY = [
  'MEMO POLICY (HIGH PRIORITY — apply on every turn):',
  '0. Think in hardware terms: memo = 手头事情的最高频工作内存（RAM）— the high-frequency working memory for the tasks on your plate; memory = 长期事实/偏好的硬盘（storage）— slow, durable long-term storage. Do not use memory as scratch space, and do not write every task update or progress into memory.',
  '1. Whenever the owner or a contact gives you a task, a long-running task, a commitment, or you are about to be interrupted, FIRST record it with memo.add (title + key notes, priority, due, session_id; tags can include pinned). Memo is alive and changes often: add/list/update/done frequently.',
  '2. Before deciding what to do, especially when resuming, after a wake, or when unsure what is pending, call memo.list or memo.search BEFORE starting; do not rely on memory alone.',
  '3. Update progress with memo.update/memo.done; archive or remove cancelled items with memo.archive/memo.remove; restore with memo.restore. Mark done when finished.',
  '4. Never duplicate an active memo for the same task; memo tools are free of owner approval and operate only on this Being\'s own memos.',
  '5. Memos are short-lived working commitments, not durable memories: do not copy them into memory.remember. Memory is the slow hard drive for long-term facts and preferences; memo is the fast RAM for current work.',
].join('\n')

function textValue(value: string | undefined, max: number, required = false) {
  const raw = (value ?? '').trim()
  if (required && !raw) throw new ToolFailure('INVALID_ARGUMENTS')
  if ([...raw].length > max) throw new ToolFailure('INVALID_ARGUMENTS')
  return raw
}
const MAX_MEMO_CHARS = 200
function countChars(value: string) {
  return [...value].length
}
function memoText(title: string | undefined, notes: string | undefined, required: boolean) {
  const cleanedTitle = (title ?? '').trim()
  const cleanedNotes = (notes ?? '').trim()
  if (required && !cleanedTitle) throw new ToolFailure('INVALID_ARGUMENTS')
  if (countChars(cleanedTitle) + countChars(cleanedNotes) > MAX_MEMO_CHARS)
    throw new ToolFailure('INVALID_ARGUMENTS')
  return { title: cleanedTitle, notes: cleanedNotes }
}
function validateStatus(value: MemoStatus | undefined): MemoStatus {
  const status = value ?? 'todo'
  if (!STATUSES.includes(status)) throw new ToolFailure('INVALID_ARGUMENTS')
  return status
}
function validatePriority(value: number | undefined) {
  const priority = value ?? 3
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) throw new ToolFailure('INVALID_ARGUMENTS')
  return priority
}
function validateDue(value: string | null | undefined) {
  const due = (value ?? '').trim()
  if (!due) return null
  if (due.length > 64 || !DUE.test(due)) throw new ToolFailure('INVALID_ARGUMENTS')
  return due
}
function validateList(value: readonly string[] | undefined, max: number) {
  const items = value ?? []
  if (items.length > 20) throw new ToolFailure('INVALID_ARGUMENTS')
  const cleaned = items.map((item) => {
    if (typeof item !== 'string') throw new ToolFailure('INVALID_ARGUMENTS')
    const text = item.trim()
    if (!text || text.length > max) throw new ToolFailure('INVALID_ARGUMENTS')
    return text
  })
  return cleaned
}
function validateSession(value: string | null | undefined) {
  const session = (value ?? '').trim()
  if (!session) return null
  if (session.length > 200) throw new ToolFailure('INVALID_ARGUMENTS')
  return session
}
function rowMemo(row: Record<string, unknown>): Memo {
  return {
    id: String(row.id),
    being: String(row.being),
    title: String(row.title),
    notes: String(row.notes),
    status: String(row.status) as MemoStatus,
    priority: Number(row.priority),
    due: row.due === null ? null : String(row.due),
    tags: JSON.parse(String(row.tags)) as string[],
    links: JSON.parse(String(row.links)) as string[],
    session_id: row.session_id === null ? null : String(row.session_id),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    completed_at: row.completed_at === null ? null : Number(row.completed_at),
  }
}
export function memoLine(memo: Memo, max = MAX_MEMO_CHARS) {
  const pinned = memo.tags.includes('pinned') ? ' pinned' : ''
  const due = memo.due ? ` due:${memo.due}` : ''
  const session = memo.session_id ? ` session:${memo.session_id}` : ''
  const line = `memo:${memo.id} [${memo.status} p${memo.priority}${pinned}] ${memo.title}${due}${session}`
  const chars = [...line]
  return chars.length <= max ? line : chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

export function openMemoStore(file: string, now: () => number = Date.now) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;')
  db.exec(`CREATE TABLE IF NOT EXISTS memos(
    id TEXT PRIMARY KEY, being TEXT NOT NULL, title TEXT NOT NULL, notes TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('todo','doing','done','archived')),
    priority INTEGER NOT NULL, due TEXT, tags TEXT NOT NULL, links TEXT NOT NULL,
    session_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    completed_at INTEGER) STRICT;
    CREATE INDEX IF NOT EXISTS memos_by_being ON memos(being,status,priority);`)

  function get(being: string, id: string): Memo | undefined {
    const row = db.prepare('SELECT * FROM memos WHERE being=? AND id=?').get(being, id) as
      | Record<string, unknown>
      | undefined
    return row ? rowMemo(row) : undefined
  }
  function mustGet(being: string, id: string): Memo {
    const memo = get(being, id)
    if (!memo) throw new ToolFailure('NOT_FOUND')
    return memo
  }
  function query(being: string, status: NonNullable<MemoQuery['status']> = 'active'): Memo[] {
    const wanted = status
    if (wanted !== 'active' && wanted !== 'all' && !STATUSES.includes(wanted))
      throw new ToolFailure('INVALID_ARGUMENTS')
    const rows = db
      .prepare(
        `SELECT * FROM memos WHERE being=? AND (? = 'all' OR (? = 'active' AND status IN ('todo','doing')) OR status = ?)
         ORDER BY CASE WHEN tags LIKE '%"pinned"%' THEN 0 ELSE 1 END, priority ASC,
         CASE WHEN due IS NULL THEN 1 ELSE 0 END, due ASC, updated_at DESC, id ASC`,
      )
      .all(being, wanted, wanted, wanted) as unknown as Record<string, unknown>[]
    return rows.map(rowMemo)
  }
  function bounded(limit: number | undefined) {
    const value = limit ?? 20
    if (!Number.isInteger(value)) throw new ToolFailure('INVALID_ARGUMENTS')
    return Math.max(1, Math.min(50, value))
  }
  function list(being: string, options: MemoQuery = {}): Memo[] {
    const tag = textValue(options.tag, 32)
    const limit = bounded(options.limit)
    const rows = query(being, options.status)
    const filtered = tag ? rows.filter((memo) => memo.tags.includes(tag)) : rows
    return filtered.slice(0, limit)
  }
  function search(being: string, needle: string, options: MemoQuery = {}): Memo[] {
    const queryText = textValue(needle, 100, true).toLowerCase()
    const limit = bounded(options.limit)
    const rows = query(being, options.status ?? 'all')
    const words = queryText.split(/\s+/u).filter(Boolean)
    const found = rows.filter((memo) => {
      const haystack = [memo.title, memo.notes, ...memo.tags, ...memo.links].join(' ').toLowerCase()
      return words.every((word) => haystack.includes(word))
    })
    return found.slice(0, limit)
  }
  function add(being: string, input: MemoInput): Memo {
    const { title, notes } = memoText(input.title, input.notes, true)
    const status = validateStatus(input.status)
    const priority = validatePriority(input.priority)
    const due = validateDue(input.due)
    const tags = validateList(input.tags, 32)
    const links = validateList(input.links, 512)
    const session = validateSession(input.sessionId)
    const at = now()
    const id = randomUUID()
    db.prepare(
      `INSERT INTO memos(id,being,title,notes,status,priority,due,tags,links,session_id,created_at,updated_at,completed_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      being,
      title,
      notes,
      status,
      priority,
      due,
      JSON.stringify(tags),
      JSON.stringify(links),
      session,
      at,
      at,
      status === 'done' ? at : null,
    )
    return mustGet(being, id)
  }
  function update(being: string, id: string, patch: MemoPatch): Memo {
    const current = mustGet(being, id)
    const { title, notes } = memoText(
      patch.title === undefined ? current.title : patch.title,
      patch.notes === undefined ? current.notes : patch.notes,
      true,
    )
    const status = patch.status === undefined ? current.status : validateStatus(patch.status)
    const priority = patch.priority === undefined ? current.priority : validatePriority(patch.priority)
    const due = patch.due === undefined ? current.due : validateDue(patch.due)
    const tags = patch.tags === undefined ? current.tags : validateList(patch.tags, 32)
    const links = patch.links === undefined ? current.links : validateList(patch.links, 512)
    const session = patch.sessionId === undefined ? current.session_id : validateSession(patch.sessionId)
    const completedAt = status === 'done' ? (current.status === 'done' ? current.completed_at : now()) : null
    db.prepare(
      `UPDATE memos SET title=?,notes=?,status=?,priority=?,due=?,tags=?,links=?,session_id=?,updated_at=?,completed_at=?
       WHERE being=? AND id=?`,
    ).run(
      title,
      notes,
      status,
      priority,
      due,
      JSON.stringify(tags),
      JSON.stringify(links),
      session,
      now(),
      completedAt,
      being,
      id,
    )
    return mustGet(being, id)
  }
  function remove(being: string, id: string): Memo {
    const memo = mustGet(being, id)
    db.prepare('DELETE FROM memos WHERE being=? AND id=?').run(being, id)
    return memo
  }
  let closed = false
  function deleteBeing(being: string) {
    return Number(db.prepare('DELETE FROM memos WHERE being=?').run(textValue(being, 200, true)).changes)
  }
  function inspect(being: string) {
    db.exec('BEGIN')
    try {
      const memos = query(being, 'active')
        .slice(0, 12)
        .map(({ id, title, notes, status, priority, due, tags, session_id, updated_at }) => ({
          id,
          title,
          notes,
          status,
          priority,
          due,
          tags,
          session_id,
          updated_at,
        }))
      const activeCount = Number(
        (db.prepare("SELECT COUNT(*) AS n FROM memos WHERE being=? AND status IN ('todo','doing')").get(being) as { n: number }).n,
      )
      const doneCount = Number(
        (db.prepare("SELECT COUNT(*) AS n FROM memos WHERE being=? AND status='done'").get(being) as { n: number }).n,
      )
      return { memos, activeCount, doneCount }
    } finally {
      db.exec('COMMIT')
    }
  }
  return {
    add,
    get,
    mustGet,
    list,
    search,
    update,
    inspect,
    deleteBeing,
    done: (being: string, id: string) => update(being, id, { status: 'done' }),
    archive: (being: string, id: string) => update(being, id, { status: 'archived' }),
    restore: (being: string, id: string) => update(being, id, { status: 'todo' }),
    remove,
    active: (being: string, limit = 12) => list(being, { status: 'active', limit }),
    close: () => {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
export type MemoStore = ReturnType<typeof openMemoStore>

function parseListArg(value: string): string[] {
  const raw = value.trim()
  if (!raw) return []
  if (raw === 'clear') return []
  if (raw.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ToolFailure('INVALID_ARGUMENTS')
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
      throw new ToolFailure('INVALID_ARGUMENTS')
    return parsed as string[]
  }
  return raw.split(',').map((item) => item.trim()).filter(Boolean)
}
function parsePriorityArg(value: string): number | undefined {
  const raw = value.trim()
  if (!raw) return undefined
  if (!/^[1-5]$/u.test(raw)) throw new ToolFailure('INVALID_ARGUMENTS')
  return Number(raw)
}
function parseLimitArg(value: string): number | undefined {
  const raw = value.trim()
  if (!raw) return undefined
  if (!/^\d+$/u.test(raw)) throw new ToolFailure('INVALID_ARGUMENTS')
  return Number(raw)
}
function parseStatusArg(value: string): MemoStatus | undefined {
  const raw = value.trim()
  if (!raw) return undefined
  if (!STATUSES.includes(raw as MemoStatus)) throw new ToolFailure('INVALID_ARGUMENTS')
  return raw as MemoStatus
}

export function memoTools(
  store: MemoStore,
  being: string,
  trace?: (type: string, data: Record<string, unknown>) => void,
): ToolProvider {
  const emit = (type: string, memo: Memo) =>
    trace?.(type, { id: memo.id, being: memo.being, title: memo.title, status: memo.status })
  const description =
    'High-priority working memory: record tasks/long work/commitments with memo.add before starting or being interrupted; call memo.list on resume; update/done/archive/remove when finished; never rely on memory alone or duplicate active memos.'
  return {
    name: 'memo',
    version: '1',
    tools: [
      {
        name: 'memo.add',
        description:
          description +
          ' Add a memo. Pass empty strings for unused optional fields; status defaults todo, priority 1 (highest)-5 (default 3), tags/links accept comma-separated text or a JSON string array; session_id empty uses the current session.',
        fields: ['title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id'],
        write: false,
        approval: false,
        execute(args, context) {
          const status = parseStatusArg(args.status!) ?? 'todo'
          const priority = parsePriorityArg(args.priority!) ?? 3
          const due = validateDue(args.due!)
          const tags = parseListArg(args.tags!)
          const links = parseListArg(args.links!)
          const explicit = textValue(args.session_id, 200)
          const sessionId = explicit || context.scope.session
          const memo = store.add(being, {
            title: args.title!,
            notes: args.notes!,
            status,
            priority,
            due,
            tags,
            links,
            sessionId,
          })
          emit('memo.add', memo)
          return JSON.stringify(memo)
        },
      },
      {
        name: 'memo.list',
        description:
          description +
          ' List memos. Pass empty status for active todo/doing (or todo/doing/done/archived/all), optional tag, optional limit 1-50 (default 20).',
        fields: ['status', 'tag', 'limit'],
        write: false,
        approval: false,
        execute(args) {
          const status = args.status!.trim() || 'active'
          if (status !== 'active' && status !== 'all' && !STATUSES.includes(status as MemoStatus))
            throw new ToolFailure('INVALID_ARGUMENTS')
          const memos = store.list(being, {
            status: status as MemoStatus | 'active' | 'all',
            tag: args.tag!,
            limit: parseLimitArg(args.limit!),
          })
          return JSON.stringify({ count: memos.length, memos })
        },
      },
      {
        name: 'memo.get',
        description: description + ' Get one memo by id.',
        fields: ['id'],
        write: false,
        approval: false,
        execute(args) {
          const memo = store.mustGet(being, textValue(args.id, 200, true))
          return JSON.stringify(memo)
        },
      },
      {
        name: 'memo.update',
        description:
          description +
          ' Update a memo by id. Empty fields keep their current value; use clear for due/session_id or [] for tags/links to clear them.',
        fields: ['id', 'title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id'],
        write: false,
        approval: false,
        execute(args) {
          const id = textValue(args.id, 200, true)
          const patch: MemoPatch = {}
          if (args.title!.trim()) patch.title = args.title!
          if (args.notes!.trim()) patch.notes = args.notes!
          if (args.status!.trim()) patch.status = parseStatusArg(args.status!)
          if (args.priority!.trim()) patch.priority = parsePriorityArg(args.priority!)
          if (args.due!.trim()) patch.due = args.due!.trim() === 'clear' ? null : validateDue(args.due!)
          if (args.tags!.trim()) patch.tags = parseListArg(args.tags!)
          if (args.links!.trim()) patch.links = parseListArg(args.links!)
          if (args.session_id!.trim())
            patch.sessionId = args.session_id!.trim() === 'clear' ? null : textValue(args.session_id, 200)
          const memo = store.update(being, id, patch)
          emit('memo.update', memo)
          return JSON.stringify(memo)
        },
      },
      {
        name: 'memo.done',
        description: description + ' Mark a memo done (sets completed_at).',
        fields: ['id'],
        write: false,
        approval: false,
        execute(args) {
          const memo = store.done(being, textValue(args.id, 200, true))
          emit('memo.done', memo)
          return JSON.stringify(memo)
        },
      },
      {
        name: 'memo.archive',
        description: description + ' Archive a memo without deleting it.',
        fields: ['id'],
        write: false,
        approval: false,
        execute(args) {
          const memo = store.archive(being, textValue(args.id, 200, true))
          emit('memo.archive', memo)
          return JSON.stringify(memo)
        },
      },
      {
        name: 'memo.restore',
        description: description + ' Restore an archived or done memo to todo.',
        fields: ['id'],
        write: false,
        approval: false,
        execute(args) {
          const memo = store.restore(being, textValue(args.id, 200, true))
          emit('memo.restore', memo)
          return JSON.stringify(memo)
        },
      },
      {
        name: 'memo.remove',
        description: description + ' Permanently remove a memo by id.',
        fields: ['id'],
        write: false,
        approval: false,
        execute(args) {
          const memo = store.remove(being, textValue(args.id, 200, true))
          emit('memo.remove', memo)
          return JSON.stringify({ removed: memo })
        },
      },
      {
        name: 'memo.search',
        description:
          description +
          ' Search title, notes, tags and links. Empty status searches all; optional limit 1-50.',
        fields: ['query', 'status', 'limit'],
        write: false,
        approval: false,
        execute(args) {
          const needle = textValue(args.query, 100, true)
          const status = args.status!.trim() || 'all'
          if (status !== 'active' && status !== 'all' && !STATUSES.includes(status as MemoStatus))
            throw new ToolFailure('INVALID_ARGUMENTS')
          const memos = store.search(being, needle, {
            status: status as MemoStatus | 'active' | 'all',
            limit: parseLimitArg(args.limit!),
          })
          return JSON.stringify({ count: memos.length, memos })
        },
      },
    ],
  }
}
