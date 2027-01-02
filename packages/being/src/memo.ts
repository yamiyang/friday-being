import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { ToolProvider } from '@kinyo/harness'

export type MemoStatus = 'todo' | 'doing' | 'done' | 'archived'
export type MemoErrorCode = 'INVALID_ARGUMENTS' | 'MEMO_TOO_LONG' | 'NOT_FOUND' | 'TOOL_FAILED'
export interface MemoFailureInfo {
  code: MemoErrorCode
  field: string
  reason: string
  hint: string
  received?: string | number
  limit?: number
  length?: number
  id?: string
}
export class MemoFailure extends Error {
  constructor(readonly detail: MemoFailureInfo) {
    super(`${detail.code}: ${detail.field} ${detail.reason}`)
  }
}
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
const MAX_MEMO_CHARS = 200
const HINT_CHECK = 'Check the memo tool description for valid arguments.'
const HINT_ID = 'Call memo.list or memo.search to get a valid memo id.'

export const MEMO_POLICY = [
  'MEMO POLICY (HIGH PRIORITY — apply on every turn):',
  '0. Think in hardware terms: memo = 手头事情的最高频工作内存（RAM）— the high-frequency working memory for the tasks on your plate; memory = 长期事实/偏好的硬盘（storage）— slow, durable long-term storage. Do not use memory as scratch space, and do not write every task update or progress into memory.',
  '1. Whenever the owner or a contact gives you a task, a long-running task, a commitment, or you are about to be interrupted, FIRST record it with memo.add (title + key notes, priority, due, session_id; tags can include pinned). Memo is alive and changes often: add/list/update/done frequently.',
  '2. Before deciding what to do, especially when resuming, after a wake, or when unsure what is pending, call memo.list or memo.search BEFORE starting; do not rely on memory alone.',
  '3. Update progress with memo.update/memo.done; archive or remove cancelled items with memo.archive/memo.remove; restore with memo.restore. Mark done when finished.',
  '4. Never duplicate an active memo for the same task; memo tools are free of owner approval and operate only on this Being\'s own memos.',
  '5. Memos are short-lived working commitments, not durable memories: do not copy them into memory.remember. Memory is the slow hard drive for long-term facts and preferences; memo is the fast RAM for current work.',
].join('\n')

function fail(info: MemoFailureInfo): never {
  throw new MemoFailure(info)
}
function bad(
  field: string,
  reason: string,
  hint = HINT_CHECK,
  extra: Partial<MemoFailureInfo> = {},
): never {
  fail({ code: 'INVALID_ARGUMENTS', field, reason, hint, ...extra })
}
function countChars(value: string) {
  return [...value].length
}
function clip(value: string) {
  return value.slice(0, 64)
}
function rawString(value: unknown, field: string, required: boolean, hint = HINT_CHECK): string {
  const input = value ?? ''
  if (typeof input !== 'string') {
    bad(field, `must be a string (received ${typeof input})`, hint, { received: typeof input })
  }
  const text = input.trim()
  if (required && !text) bad(field, 'must not be empty', hint, { received: input })
  return text
}
function optionalText(value: unknown, field: string, max: number, hint = HINT_CHECK): string {
  const text = rawString(value, field, false, hint)
  const length = countChars(text)
  if (length > max) {
    bad(field, `must be at most ${max} characters (got ${length})`, hint, {
      length,
      limit: max,
      received: clip(text),
    })
  }
  return text
}
function memoText(title: unknown, notes: unknown, required: boolean) {
  const cleanedTitle = rawString(
    title,
    'title',
    required,
    'A memo needs a non-empty title. Omit title when updating to keep the current title.',
  )
  const cleanedNotes = rawString(
    notes,
    'notes',
    false,
    'Use notes:"" to clear notes; total title+notes must be at most 200 characters.',
  )
  const titleLength = countChars(cleanedTitle)
  const notesLength = countChars(cleanedNotes)
  const total = titleLength + notesLength
  if (total > MAX_MEMO_CHARS) {
    const field = titleLength > MAX_MEMO_CHARS ? 'title' : notesLength > MAX_MEMO_CHARS ? 'notes' : 'title+notes'
    const length = field === 'title+notes' ? total : field === 'title' ? titleLength : notesLength
    const reason =
      field === 'title+notes'
        ? `total must be at most ${MAX_MEMO_CHARS} Unicode code points (got ${total})`
        : `must be at most ${MAX_MEMO_CHARS} Unicode code points (got ${length})`
    fail({
      code: 'MEMO_TOO_LONG',
      field,
      reason,
      hint: 'Shorten title or notes; total title+notes must be <= 200 characters. Use notes:"" to clear notes.',
      length,
      limit: MAX_MEMO_CHARS,
    })
  }
  return { title: cleanedTitle, notes: cleanedNotes }
}
function validateStatus(value: unknown): MemoStatus {
  const status = value ?? 'todo'
  if (typeof status !== 'string' || !STATUSES.includes(status as MemoStatus)) {
    bad('status', `must be one of todo, doing, done, archived (got ${String(status)})`, 'Use todo, doing, done or archived; omit or pass "" to keep the current status.', {
      received: String(status),
    })
  }
  return status as MemoStatus
}
function parseStatusArg(value: unknown, field = 'status'): MemoStatus | undefined {
  const raw = rawString(value, field, false, 'Use todo, doing, done or archived; pass "" to keep the current value.')
  if (!raw) return undefined
  if (!STATUSES.includes(raw as MemoStatus)) {
    bad(field, `must be one of todo, doing, done, archived (got "${raw}")`, 'Use todo, doing, done or archived; pass "" to keep the current value.', {
      received: raw,
    })
  }
  return raw as MemoStatus
}
function validatePriority(value: unknown): number {
  const priority = value ?? 3
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 5) {
    bad('priority', `must be an integer from 1 (highest) to 5 (lowest) (got ${String(priority)})`, 'Use 1 (highest) to 5 (lowest); default is 3.', {
      received: String(priority),
    })
  }
  return priority
}
function parsePriorityArg(value: unknown): number | undefined {
  const raw = rawString(value, 'priority', false, 'Use 1 (highest) to 5 (lowest); pass "" to keep the current value.')
  if (!raw) return undefined
  if (!/^[1-5]$/u.test(raw)) {
    bad('priority', `must be an integer from 1 (highest) to 5 (lowest) (got "${raw}")`, 'Use 1 (highest) to 5 (lowest); pass "" to keep the current value.', {
      received: raw,
    })
  }
  return Number(raw)
}
function validateDue(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    bad('due', `must be YYYY-MM-DD or ISO date string (received ${typeof value})`, 'Use YYYY-MM-DD, an ISO date, "" or "clear" to clear due.', {
      received: typeof value,
    })
  }
  const due = value.trim()
  if (!due) return null
  if (due.length > 64) {
    bad('due', `must be at most 64 characters (got ${due.length})`, 'Use YYYY-MM-DD, an ISO date, "" or "clear" to clear due.', {
      length: due.length,
      limit: 64,
      received: clip(due),
    })
  }
  if (!DUE.test(due)) {
    bad('due', `must be YYYY-MM-DD or ISO date (got "${due}")`, 'Use YYYY-MM-DD, an ISO date, "" or "clear" to clear due.', {
      received: due,
    })
  }
  return due
}
function validateList(value: unknown, max: number, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    bad(field, `must be an array of strings (received ${typeof value})`, `Pass a comma-separated string, JSON array string, [] or "" to clear ${field}.`, {
      received: typeof value,
    })
  }
  if (value.length > 20) {
    bad(field, `must have at most 20 items (got ${value.length})`, `Pass at most 20 items for ${field}.`, {
      length: value.length,
      limit: 20,
    })
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      bad(field, `item ${index} must be a string (received ${typeof item})`, `Each ${field} item must be a non-empty string.`, {
        received: typeof item,
      })
    }
    const text = item.trim()
    if (!text) {
      bad(field, `item ${index} must not be empty`, `Each ${field} item must be a non-empty string.`, {
        received: item,
      })
    }
    const length = text.length
    if (length > max) {
      bad(field, `item ${index} must be at most ${max} characters (got ${length})`, `Shorten ${field} item ${index}.`, {
        length,
        limit: max,
        received: clip(text),
      })
    }
    return text
  })
}
function validateSession(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    bad('session_id', `must be a string (received ${typeof value})`, 'Use "" or "clear" to clear session_id, or omit it to keep it.', {
      received: typeof value,
    })
  }
  const session = value.trim()
  if (!session) return null
  if (session.length > 200) {
    bad('session_id', `must be at most 200 characters (got ${session.length})`, 'Use a shorter session id, "" or "clear" to clear it.', {
      length: session.length,
      limit: 200,
      received: clip(session),
    })
  }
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
    if (!memo) {
      fail({
        code: 'NOT_FOUND',
        field: 'id',
        id,
        reason: `memo "${id}" was not found`,
        hint: HINT_ID,
      })
    }
    return memo
  }
  function query(being: string, status: NonNullable<MemoQuery['status']> = 'active'): Memo[] {
    const wanted = status
    if (wanted !== 'active' && wanted !== 'all' && !STATUSES.includes(wanted)) {
      bad('status', `must be active, all, todo, doing, done or archived (got ${String(wanted)})`, 'Use active, all, todo, doing, done or archived.', {
        received: String(wanted),
      })
    }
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
    if (!Number.isInteger(value)) {
      bad('limit', `must be an integer between 1 and 50 (got ${String(value)})`, 'Use a limit from 1 to 50; default is 20.', {
        received: String(value),
      })
    }
    return Math.max(1, Math.min(50, value))
  }
  function list(being: string, options: MemoQuery = {}): Memo[] {
    const tag = optionalText(options.tag, 'tag', 32, 'Pass a short tag name, or "" for no tag filter.')
    const limit = bounded(options.limit)
    const rows = query(being, options.status)
    const filtered = tag ? rows.filter((memo) => memo.tags.includes(tag)) : rows
    return filtered.slice(0, limit)
  }
  function search(being: string, needle: string, options: MemoQuery = {}): Memo[] {
    const queryText = optionalText(needle, 'query', 100, 'Pass a non-empty search query of at most 100 characters.')
    if (!queryText) bad('query', 'must not be empty', 'Pass a non-empty search query of at most 100 characters.', { received: needle })
    const limit = bounded(options.limit)
    const rows = query(being, options.status ?? 'all')
    const words = queryText.toLowerCase().split(/\s+/u).filter(Boolean)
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
    const tags = validateList(input.tags, 32, 'tags')
    const links = validateList(input.links, 512, 'links')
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
    const tags = patch.tags === undefined ? current.tags : validateList(patch.tags, 32, 'tags')
    const links = patch.links === undefined ? current.links : validateList(patch.links, 512, 'links')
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
    const name = rawString(being, 'being', true)
    return Number(db.prepare('DELETE FROM memos WHERE being=?').run(name).changes)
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

function parseListArg(value: unknown, field: string): string[] {
  const max = field === 'tags' ? 32 : 512
  if (Array.isArray(value)) return validateList(value, max, field)
  if (value === undefined || value === null) return []
  if (typeof value !== 'string') {
    bad(field, `must be a string list or JSON array string (received ${typeof value})`, `Pass a comma-separated string, JSON array string, [] or "" to clear ${field}.`, {
      received: typeof value,
    })
  }
  const raw = value.trim()
  if (!raw || raw === 'clear' || raw === '[]') return []
  if (raw.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      bad(field, `invalid JSON array (got "${clip(raw)}")`, `Pass a valid JSON array of strings, comma-separated text, or "" to clear ${field}.`, {
        received: clip(raw),
      })
    }
    return validateList(parsed, max, field)
  }
  return validateList(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    max,
    field,
  )
}
function parseLimitArg(value: unknown): number | undefined {
  const raw = rawString(value, 'limit', false, 'Use a limit from 1 to 50; pass "" for the default 20.')
  if (!raw) return undefined
  if (!/^\d+$/u.test(raw)) {
    bad('limit', `must be an integer between 1 and 50 (got "${raw}")`, 'Use a limit from 1 to 50; pass "" for the default 20.', {
      received: raw,
    })
  }
  return Number(raw)
}
function parseClearArg(value: unknown): Set<string> {
  const allowed = ['notes', 'due', 'session_id', 'tags', 'links']
  const hint = 'Use clear="notes,due,session_id,tags,links" or clear=\'["notes","due"]\'; allowed fields: notes, due, session_id, tags, links.'
  if (value === undefined || value === null) return new Set<string>()
  let items: unknown[]
  if (Array.isArray(value)) items = value
  else if (typeof value === 'string') {
    const raw = value.trim()
    if (!raw || raw === '[]') return new Set<string>()
    if (raw.startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        bad('clear', `invalid JSON array (got "${clip(raw)}")`, hint, { received: clip(raw) })
      }
      items = parsed as unknown[]
    } else {
      items = raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    }
  } else {
    bad('clear', `must be a comma-separated string, JSON array string or string[] (received ${typeof value})`, hint, {
      received: typeof value,
    })
  }
  const names = items.map((item, index) => {
    if (typeof item !== 'string') {
      bad('clear', `item ${index} must be a string (received ${typeof item})`, hint, {
        received: typeof item,
      })
    }
    return item.trim()
  })
  const invalid = names.filter((item) => !allowed.includes(item))
  if (invalid.length) {
    bad('clear', `unsupported fields ${JSON.stringify(invalid)}; allowed: notes, due, session_id, tags, links`, hint, {
      received: invalid.join(','),
    })
  }
  return new Set(names)
}
function memoError(tool: string, error: unknown): string {
  const detail: MemoFailureInfo =
    error instanceof MemoFailure
      ? error.detail
      : {
          code: 'TOOL_FAILED',
          field: 'request',
          reason: String(error),
          hint: 'Unexpected memo tool failure; retry or inspect memo.list.',
        }
  const payload: Record<string, unknown> = {
    code: detail.code,
    tool,
    field: detail.field,
    message: `${detail.code}: ${tool}.${detail.field} ${detail.reason}`,
    hint: detail.hint,
  }
  if (detail.received !== undefined) payload.received = detail.received
  if (detail.limit !== undefined) payload.limit = detail.limit
  if (detail.length !== undefined) payload.length = detail.length
  if (detail.id !== undefined) payload.id = detail.id
  return JSON.stringify({ ok: false, error: payload })
}
function runTool(tool: string, action: () => string): string {
  try {
    return action()
  } catch (error) {
    return memoError(tool, error)
  }
}
function idValue(value: unknown): string {
  const id = rawString(value, 'id', true, HINT_ID)
  const length = countChars(id)
  if (length > 200) {
    bad('id', `must be at most 200 characters (got ${length})`, HINT_ID, {
      length,
      limit: 200,
      received: clip(id),
    })
  }
  return id
}
function statusFilter(value: unknown, fallback: 'active' | 'all'): MemoStatus | 'active' | 'all' {
  const raw = rawString(value, 'status', false, 'Use active, all, todo, doing, done or archived; pass "" for the default.')
  if (!raw) return fallback
  if (raw !== 'active' && raw !== 'all' && !STATUSES.includes(raw as MemoStatus)) {
    bad('status', `must be active, all, todo, doing, done or archived (got "${raw}")`, 'Use active, all, todo, doing, done or archived; pass "" for the default.', {
      received: raw,
    })
  }
  return raw as MemoStatus | 'active' | 'all'
}

export function memoTools(
  store: MemoStore,
  being: string,
  trace?: (type: string, data: Record<string, unknown>) => void,
): ToolProvider {
  const emit = (type: string, memo: Memo) =>
    trace?.(type, { id: memo.id, being: memo.being, title: memo.title, status: memo.status })
  const description =
    'High-priority working memory: record tasks/long work/commitments with memo.add before starting or being interrupted; call memo.list on resume; update/done/archive/remove when finished; never rely on memory alone or duplicate active memos. Errors return JSON {ok:false,error:{code,field,message,hint,...}} with the exact field and reason.'
  return {
    name: 'memo',
    version: '1',
    tools: [
      {
        name: 'memo.add',
        description:
          description +
          ' Add a memo. Only title is required; omitted or empty optional fields use defaults (status=todo, priority=3, notes="", due/session_id empty, tags/links empty). status: todo/doing/done/archived; priority: 1 (highest)-5; due: YYYY-MM-DD or ISO; tags/links: comma-separated text or JSON array string; session_id empty uses the current session. Total title+notes must be <= 200 Unicode code points; overlong content returns MEMO_TOO_LONG.',
        fields: ['title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id'],
        optional: ['title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id'],
        write: false,
        approval: false,
        execute(args, context) {
          return runTool('memo.add', () => {
            const explicit = validateSession(args.session_id)
            const memo = store.add(being, {
              title: args.title!,
              notes: args.notes,
              status: parseStatusArg(args.status) ?? 'todo',
              priority: parsePriorityArg(args.priority) ?? 3,
              due: validateDue(args.due),
              tags: parseListArg(args.tags, 'tags'),
              links: parseListArg(args.links, 'links'),
              sessionId: explicit ?? context.scope.session,
            })
            emit('memo.add', memo)
            return JSON.stringify(memo)
          })
        },
      },
      {
        name: 'memo.list',
        description:
          description +
          ' List memos. status: active (default todo/doing), all, or todo/doing/done/archived; tag: optional tag filter; limit: 1-50 (default 20).',
        fields: ['status', 'tag', 'limit'],
        optional: ['status', 'tag', 'limit'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.list', () => {
            const memos = store.list(being, {
              status: statusFilter(args.status, 'active'),
              tag: args.tag,
              limit: parseLimitArg(args.limit),
            })
            return JSON.stringify({ count: memos.length, memos })
          })
        },
      },
      {
        name: 'memo.get',
        description: description + ' Get one memo by exact id.',
        fields: ['id'],
        optional: ['id'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.get', () => JSON.stringify(store.mustGet(being, idValue(args.id))))
        },
      },
      {
        name: 'memo.update',
        description:
          description +
          ' Update a memo by id. Only id is required; omit any other field to keep it unchanged. Empty-string/clear semantics: title="" is rejected (a memo must keep a non-empty title); notes="" clears notes; due="" or due="clear" clears due; session_id="" or session_id="clear" clears session_id; tags="" or tags="clear" or tags="[]" clears tags; links="" or links="clear" or links="[]" clears links; status="" keeps current status (invalid non-empty status rejected); priority="" keeps current priority (invalid non-empty priority rejected). clear is optional and accepts comma-separated names, a JSON array string, or a string[] (e.g. clear="notes,due" or clear=\'["notes","session_id","tags","links"]\') to clear those fields; allowed names: notes, due, session_id, tags, links. Examples: memo.update(id="...", notes="new SHA") updates only notes; memo.update(id="...", notes="") clears notes; memo.update(id="...", due="", session_id="", tags="", links="") clears them; memo.update(id="...", clear="notes,due") clears both. Total title+notes must be <= 200 Unicode code points; overlong content returns MEMO_TOO_LONG with field/length/limit.',
        fields: ['id', 'title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id', 'clear'],
        optional: ['id', 'title', 'notes', 'status', 'priority', 'due', 'tags', 'links', 'session_id', 'clear'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.update', () => {
            const id = idValue(args.id)
            const clear = parseClearArg(args.clear)
            const patch: MemoPatch = {}
            if (clear.has('notes')) patch.notes = ''
            if (clear.has('due')) patch.due = null
            if (clear.has('session_id')) patch.sessionId = null
            if (clear.has('tags')) patch.tags = []
            if (clear.has('links')) patch.links = []
            if (args.title !== undefined) {
              patch.title = rawString(
                args.title,
                'title',
                true,
                'Omit title to keep the current title; a memo cannot have an empty title.',
              )
            }
            if (args.notes !== undefined) patch.notes = rawString(args.notes, 'notes', false, 'Use notes:"" to clear notes.')
            if (args.status !== undefined) {
              const parsed = parseStatusArg(args.status)
              if (parsed !== undefined) patch.status = parsed
            }
            if (args.priority !== undefined) {
              const parsed = parsePriorityArg(args.priority)
              if (parsed !== undefined) patch.priority = parsed
            }
            if (args.due !== undefined) {
              const raw = rawString(args.due, 'due', false, 'Use YYYY-MM-DD, "", or "clear" to clear due.')
              patch.due = raw === '' || raw === 'clear' ? null : validateDue(raw)
            }
            if (args.tags !== undefined) patch.tags = parseListArg(args.tags, 'tags')
            if (args.links !== undefined) patch.links = parseListArg(args.links, 'links')
            if (args.session_id !== undefined) {
              const raw = rawString(args.session_id, 'session_id', false, 'Use "" or "clear" to clear session_id.')
              patch.sessionId = raw === '' || raw === 'clear' ? null : validateSession(raw)
            }
            const memo = store.update(being, id, patch)
            emit('memo.update', memo)
            return JSON.stringify(memo)
          })
        },
      },
      {
        name: 'memo.done',
        description: description + ' Mark a memo done (sets completed_at).',
        fields: ['id'],
        optional: ['id'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.done', () => {
            const memo = store.done(being, idValue(args.id))
            emit('memo.done', memo)
            return JSON.stringify(memo)
          })
        },
      },
      {
        name: 'memo.archive',
        description: description + ' Archive a memo without deleting it.',
        fields: ['id'],
        optional: ['id'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.archive', () => {
            const memo = store.archive(being, idValue(args.id))
            emit('memo.archive', memo)
            return JSON.stringify(memo)
          })
        },
      },
      {
        name: 'memo.restore',
        description: description + ' Restore an archived or done memo to todo.',
        fields: ['id'],
        optional: ['id'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.restore', () => {
            const memo = store.restore(being, idValue(args.id))
            emit('memo.restore', memo)
            return JSON.stringify(memo)
          })
        },
      },
      {
        name: 'memo.remove',
        description: description + ' Permanently remove a memo by id.',
        fields: ['id'],
        optional: ['id'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.remove', () => {
            const memo = store.remove(being, idValue(args.id))
            emit('memo.remove', memo)
            return JSON.stringify({ removed: memo })
          })
        },
      },
      {
        name: 'memo.search',
        description:
          description +
          ' Search title, notes, tags and links. query is required (<=100 chars); status empty searches all; limit 1-50 (default 20).',
        fields: ['query', 'status', 'limit'],
        optional: ['query', 'status', 'limit'],
        write: false,
        approval: false,
        execute(args) {
          return runTool('memo.search', () => {
            const needle = optionalText(args.query, 'query', 100, 'Pass a non-empty search query of at most 100 characters.')
            if (!needle) bad('query', 'must not be empty', 'Pass a non-empty search query of at most 100 characters.', { received: String(args.query ?? '') })
            const memos = store.search(being, needle, {
              status: statusFilter(args.status, 'all'),
              limit: parseLimitArg(args.limit),
            })
            return JSON.stringify({ count: memos.length, memos })
          })
        },
      },
    ],
  }
}
