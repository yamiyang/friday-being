import type { DatabaseSync } from 'node:sqlite'
import { atomic, closeWindows } from './store.js'
import type { View } from './memory.js'
import type { ContextArchive, ContextBlock, ContextMessage } from 'fridai-sdk'

type Audience = View['audience']

// The working record of each conversation, one window per session and audience.
// Window IDs are never reused. Closing a window erases its text, and a run that
// still holds the old ID can no longer read or write anything.
export function transcripts(db: DatabaseSync, space: string) {
  /** Continue a window, or start an empty one if it was opened under other terms. */
  function open(session: string, audience: Audience, view: string) {
    db.prepare('DELETE FROM window_v1 WHERE space=? AND session=? AND audience=? AND view<>?').run(
      space,
      session,
      audience,
      view,
    )
    db.prepare('INSERT OR IGNORE INTO window_v1(space,session,audience,view) VALUES(?,?,?,?)').run(
      space,
      session,
      audience,
      view,
    )
    const row = db
      .prepare('SELECT id FROM window_v1 WHERE space=? AND session=? AND audience=?')
      .get(space, session, audience)!
    return Number(row.id)
  }
  function next(table: 'message_v1' | 'block_v1', window: number) {
    const row = db.prepare(`SELECT COALESCE(MAX(id),0)+1 AS id FROM ${table} WHERE window=?`)
    return Number(row.get(window)!.id)
  }
  const block = (row: Record<string, unknown>) =>
    ({
      id: row.id,
      level: row.level,
      from: row.first,
      to: row.last,
      sources: JSON.parse(String(row.sources)),
      tools: JSON.parse(String(row.tools)),
      content: row.content,
    }) as ContextBlock
  function archive(window: number): ContextArchive {
    return {
      append({ turn, role, tool, content }) {
        const id = next('message_v1', window)
        db.prepare('INSERT INTO message_v1 VALUES(?,?,?,?,?,?)').run(
          window,
          id,
          turn ?? id,
          role,
          tool ?? null,
          content,
        )
        return id
      },
      messages: (from, to) =>
        db
          .prepare(
            'SELECT id,turn,role,tool,content FROM message_v1 WHERE window=? AND id>=? AND id<=? ORDER BY id',
          )
          .all(window, from, Math.min(to, Number.MAX_SAFE_INTEGER))
          .map((row) => ({ ...row, tool: row.tool ?? undefined }) as ContextMessage),
      blocks: () =>
        db
          .prepare('SELECT * FROM block_v1 WHERE window=? AND retired=0 ORDER BY first')
          .all(window)
          .map(block),
      block(id) {
        const row = db.prepare('SELECT * FROM block_v1 WHERE window=? AND id=?').get(window, id)
        return row && block(row)
      },
      commit({ level, from, to, sources, tools, content }) {
        return atomic(db, () => {
          const id = next('block_v1', window)
          db.prepare('INSERT INTO block_v1 VALUES(?,?,?,?,?,?,?,?,0)').run(
            window,
            id,
            level,
            from,
            to,
            JSON.stringify(sources),
            JSON.stringify(tools),
            content,
          )
          for (const source of sources)
            db.prepare('UPDATE block_v1 SET retired=1 WHERE window=? AND id=?').run(window, source)
          return id
        })
      },
    }
  }
  return { open, archive, close: (session: string) => closeWindows(db, space, session) }
}
