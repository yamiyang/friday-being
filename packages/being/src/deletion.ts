import { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { openMemoStore } from './memo.js'
import { atomic, text } from './store.js'

export interface DeleteCounts {
  identity: number
  links: number
  notes: number
  events: number
  forgotten: number
  wallets: number
  runs: number
  windows: number
  historyUsage: number
  transcriptMessages: number
  transcriptImages: number
  blocks: number
  sessions: number
  sessionMessages: number
  a2aSessions: number
  sessionSeen: number
  critic: number
  dream: number
  life: number
  watch: number
  psyche: number
  feedback: number
  a2aTasks: number
  planSelections: number
  turns: number
  attempts: number
  enrolled: number
  personalIds: number
  memos: number
  lifecycleFocus: number
  lifecycleEvents: number
}
export interface DeleteSummary {
  name: string
  deleted: true
  removed: DeleteCounts
}
export interface DeleteOptions {
  runtimeDb?: DatabaseSync
  lifecycleDb?: DatabaseSync
}
const SPACE_TABLES = [
  ['links', 'links'],
  ['notes', 'notes'],
  ['events', 'events'],
  ['forgotten', 'forgotten'],
  ['wallets', 'wallets'],
  ['runs', 'runs'],
  ['sessions_v1', 'sessions'],
  ['session_messages_v1', 'sessionMessages'],
  ['a2a_sessions_v1', 'a2aSessions'],
  ['session_seen_v1', 'sessionSeen'],
  ['critic_v1', 'critic'],
  ['dream_v1', 'dream'],
  ['life_v1', 'life'],
  ['watch_v1', 'watch'],
  ['psyche_v1', 'psyche'],
  ['feedback_v1', 'feedback'],
  ['a2a_v1', 'a2aTasks'],
] as const
function emptyCounts(): DeleteCounts {
  return {
    identity: 0,
    links: 0,
    notes: 0,
    events: 0,
    forgotten: 0,
    wallets: 0,
    runs: 0,
    windows: 0,
    historyUsage: 0,
    transcriptMessages: 0,
    transcriptImages: 0,
    blocks: 0,
    sessions: 0,
    sessionMessages: 0,
    a2aSessions: 0,
    sessionSeen: 0,
    critic: 0,
    dream: 0,
    life: 0,
    watch: 0,
    psyche: 0,
    feedback: 0,
    a2aTasks: 0,
    planSelections: 0,
    turns: 0,
    attempts: 0,
    enrolled: 0,
    personalIds: 0,
    memos: 0,
    lifecycleFocus: 0,
    lifecycleEvents: 0,
  }
}
function exists(db: DatabaseSync, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
}
function del(db: DatabaseSync, table: string, column: string, value: string) {
  if (!exists(db, table)) return 0
  return Number(db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(value).changes)
}
function delWhere(db: DatabaseSync, table: string, where: string, value: string) {
  if (!exists(db, table)) return 0
  return Number(db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(value).changes)
}
function optional(file: string) {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile() || info.nlink !== 1) throw Error('INVALID_BEING_PATH')
  return info
}

/** Remove every Being-owned row for one identity; Chat-owned rows are removed by its caller. */
export function deleteBeingData(
  home: string,
  rawName: string,
  options: DeleteOptions = {},
): DeleteSummary {
  const name = text(rawName, 128)
  const root = join(home, '.friday', 'being')
  const memoryFile = join(root, 'memory.sqlite')
  const memory = optional(memoryFile)
  if (!memory) throw Error('NOT_FOUND')
  const db = new DatabaseSync(memoryFile)
  try {
    db.exec('PRAGMA busy_timeout=5000')
    if (!exists(db, 'beings')) throw Error('NOT_FOUND')
    const space = JSON.stringify(['local', 'self', name])
    if (!db.prepare('SELECT 1 FROM beings WHERE space=?').get(space)) throw Error('NOT_FOUND')
    const total = Number((db.prepare('SELECT COUNT(*) AS n FROM beings').get() as { n: number }).n)
    if (total <= 1) throw Error('LAST_BEING')
    const removed = emptyCounts()
    const runtimeFile = join(root, 'runtime.sqlite')
    let runtimeDb = options.runtimeDb
    let runtimeOpened = false
    if (!runtimeDb) {
      const runtimeInfo = optional(runtimeFile)
      if (runtimeInfo) {
        runtimeDb = new DatabaseSync(runtimeFile)
        runtimeOpened = true
        runtimeDb.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON')
      }
    }
    if (runtimeDb) {
      try {
        removed.attempts = delWhere(
          runtimeDb,
          'attempts_v1',
          'key IN (SELECT key FROM turns_v1 WHERE name=?)',
          name,
        )
        removed.turns = del(runtimeDb, 'turns_v1', 'name', name)
        removed.enrolled = delWhere(
          runtimeDb,
          'enrolled',
          'id IN (SELECT id FROM personal_ids WHERE alias=?)',
          name,
        )
        removed.personalIds = del(runtimeDb, 'personal_ids', 'alias', name)
      } finally {
        if (runtimeOpened) runtimeDb.close()
      }
    }
    const memoFile = join(root, 'memo.sqlite')
    if (optional(memoFile)) {
      const memo = openMemoStore(memoFile)
      try {
        removed.memos = memo.deleteBeing(name)
      } finally {
        memo.close()
      }
    }
    const lifecycleFile = join(root, 'lifecycle.sqlite')
    let lifecycleDb = options.lifecycleDb
    let lifecycleOpened = false
    if (!lifecycleDb) {
      const lifecycleInfo = optional(lifecycleFile)
      if (lifecycleInfo) {
        lifecycleDb = new DatabaseSync(lifecycleFile)
        lifecycleOpened = true
        lifecycleDb.exec('PRAGMA busy_timeout=5000')
      }
    }
    if (lifecycleDb) {
      try {
        removed.lifecycleFocus = del(lifecycleDb, 'focus_v1', 'space', 'lifecycle:' + name)
        removed.lifecycleEvents = del(lifecycleDb, 'lifecycle_events_v1', 'being', name)
      } finally {
        if (lifecycleOpened) lifecycleDb.close()
      }
    }
    const plansFile = join(root, 'plans.sqlite')
    if (optional(plansFile)) {
      const plansDb = new DatabaseSync(plansFile)
      try {
        plansDb.exec('PRAGMA busy_timeout=5000')
        removed.planSelections = del(plansDb, 'plan_selection_v1', 'name', name)
      } finally {
        plansDb.close()
      }
    }
    atomic(db, () => {
      removed.transcriptImages = delWhere(
        db,
        'message_images_v1',
        'message IN (SELECT id FROM message_v1 WHERE window IN (SELECT id FROM window_v1 WHERE space=?))',
        space,
      )
      removed.transcriptMessages = delWhere(
        db,
        'message_v1',
        'window IN (SELECT id FROM window_v1 WHERE space=?)',
        space,
      )
      removed.historyUsage = delWhere(
        db,
        'history_usage_v1',
        'window IN (SELECT id FROM window_v1 WHERE space=?)',
        space,
      )
      removed.blocks = delWhere(
        db,
        'block_v1',
        'window IN (SELECT id FROM window_v1 WHERE space=?)',
        space,
      )
      removed.windows = del(db, 'window_v1', 'space', space)
      for (const [table, key] of SPACE_TABLES) removed[key] = del(db, table, 'space', space)
      removed.identity = del(db, 'beings', 'space', space)
    })
    return { name, deleted: true, removed }
  } finally {
    db.close()
  }
}
