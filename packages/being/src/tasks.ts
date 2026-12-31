import type { DatabaseSync } from 'node:sqlite'
import type { Task, TaskStore } from 'fridai-sdk/a2a'

export interface DurableTasks extends TaskStore {
  /** Remember that this task may change files, so a crash leaves its outcome unknown. */
  touch(principal: string, id: string): void
  /** Count the tasks one contact started since a time in epoch milliseconds. */
  started(principal: string, since: number): number
  /** The latest completed tasks of one context, oldest first. */
  recent(principal: string, contextId: string, limit: number): Task[]
  /** Unfinished tasks that may have changed files. A running turn may still own one. */
  uncertain(): { principal: string; task: Task }[]
}
const running = ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING']

/** Open this before any channel starts. Tasks still marked as running were cut off. */
export function durableTasks(db: DatabaseSync, space: string, now: () => number): DurableTasks {
  db.exec(`CREATE TABLE IF NOT EXISTS a2a_v1(space TEXT,principal TEXT,id TEXT,created INTEGER,
 touched INTEGER DEFAULT 0,state TEXT,payload TEXT,PRIMARY KEY(space,principal,id)) STRICT`)
  const parse = (row: Record<string, unknown>) => JSON.parse(String(row.payload)) as Task
  function save(principal: string, task: Task) {
    db.prepare(
      `INSERT INTO a2a_v1(space,principal,id,created,state,payload) VALUES(?,?,?,?,?,?)
 ON CONFLICT DO UPDATE SET state=excluded.state,payload=excluded.payload`,
    ).run(space, principal, task.id, now(), task.status.state, JSON.stringify(task))
  }
  const open = (touched: 0 | 1) =>
    db
      .prepare(
        'SELECT principal,payload FROM a2a_v1 WHERE space=? AND touched=? AND state IN (?,?) ORDER BY rowid',
      )
      .all(space, touched, ...running)
      .map((row) => ({ principal: String(row.principal), task: parse(row) }))
  for (const { principal, task } of open(0)) {
    const timestamp = new Date(now()).toISOString()
    save(principal, { ...task, status: { state: 'TASK_STATE_FAILED', timestamp } })
  }

  function load(principal: string, id: string) {
    const row = db
      .prepare('SELECT payload FROM a2a_v1 WHERE space=? AND principal=? AND id=?')
      .get(space, principal, id)
    return row && parse(row)
  }
  return {
    load,
    save,
    find: (principal, messageId) =>
      db
        .prepare(
          `SELECT payload FROM a2a_v1 WHERE space=? AND principal=? AND EXISTS(
 SELECT 1 FROM json_each(payload,'$.history') WHERE value->>'messageId'=? AND value->>'role'='ROLE_USER')
 ORDER BY rowid`,
        )
        .all(space, principal, messageId)
        .map(parse),
    list: (principal) =>
      db
        .prepare('SELECT payload FROM a2a_v1 WHERE space=? AND principal=? ORDER BY rowid')
        .all(space, principal)
        .map(parse),
    touch(principal, id) {
      db.prepare('UPDATE a2a_v1 SET touched=1 WHERE space=? AND principal=? AND id=?').run(
        space,
        principal,
        id,
      )
    },
    started: (principal, since) =>
      Number(
        db
          .prepare(
            'SELECT COUNT(*) AS total FROM a2a_v1 WHERE space=? AND principal=? AND created>=?',
          )
          .get(space, principal, since)!.total,
      ),
    recent: (principal, contextId, limit) =>
      db
        .prepare(
          `SELECT payload FROM a2a_v1 WHERE space=? AND principal=? AND state='TASK_STATE_COMPLETED'
 AND payload->>'contextId'=? ORDER BY rowid DESC LIMIT ?`,
        )
        .all(space, principal, contextId, limit)
        .map(parse)
        .reverse(),
    uncertain: () => open(1),
  }
}
