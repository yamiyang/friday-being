import type { DatabaseSync } from 'node:sqlite'
import { atomic, closeWindows } from './store.js'
import type { View } from './memory.js'
import type { ContextArchive, ContextBlock, ContextMessage } from '@kinyo/harness'

type Audience = View['audience']

// The working record of each conversation, one window per session and audience.
// Window IDs are never reused. Closing a window erases its text, and a run that
// still holds the old ID can no longer read or write anything.
export function transcripts(db: DatabaseSync, space: string) {
  const cached = new Map<number, { session: string; archive: ContextArchive }>()
  /** Retire overlapping duplicate blocks from older writers, keeping one ordered cover. */
  function heal(window: number) {
    const live = db
      .prepare(
        'SELECT id,first,last FROM block_v1 WHERE window=? AND retired=0 ORDER BY first,last DESC,id DESC',
      )
      .all(window) as { id: number; first: number; last: number }[]
    const kept: typeof live = []
    for (const block of live) {
      const previous = kept.at(-1)
      if (!previous || block.first > previous.last) {
        kept.push(block)
        continue
      }
      const retire = block.last > previous.last ? previous : block
      if (retire === previous) kept[kept.length - 1] = block
      db.prepare('UPDATE block_v1 SET retired=1 WHERE window=? AND id=?').run(window, retire.id)
    }
  }
  /** Continue a window, or start an empty one if it was opened under other terms. */
  function open(session: string, audience: Audience, view: string) {
    for (const row of db
      .prepare('SELECT id FROM window_v1 WHERE space=? AND session=? AND audience=? AND view<>?')
      .all(space, session, audience, view))
      cached.delete(Number(row.id))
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
    const window = Number(row.id)
    heal(window)
    return window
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
    const existing = cached.get(window)
    if (existing) return existing.archive
    const session = String(
      db.prepare('SELECT session FROM window_v1 WHERE id=?').get(window)!.session,
    )
    const value: ContextArchive = {
      get shared() {
        return value
      },
      append({ turn, role, tool, content, images }) {
        const id = next('message_v1', window)
        db.prepare('INSERT INTO message_v1 VALUES(?,?,?,?,?,?)').run(
          window,
          id,
          turn ?? id,
          role,
          tool ?? null,
          content,
        )
        if (images?.length)
          db.prepare('INSERT INTO message_images_v1 VALUES(?,?,?)').run(
            window,
            id,
            JSON.stringify(images),
          )
        return id
      },
      messages: (from, to) =>
        db
          .prepare(
            `SELECT m.id,m.turn,m.role,m.tool,m.content,i.images
             FROM message_v1 m LEFT JOIN message_images_v1 i
             ON i.window=m.window AND i.message=m.id
             WHERE m.window=? AND m.id>=? AND m.id<=? ORDER BY m.id`,
          )
          .all(window, from, Math.min(to, Number.MAX_SAFE_INTEGER))
          .map(({ images, ...row }) => ({
            ...row,
            tool: row.tool ?? undefined,
            ...(images ? { images: JSON.parse(String(images)) } : {}),
          }) as ContextMessage),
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
          if (!db.prepare('SELECT 1 FROM window_v1 WHERE id=?').get(window))
            throw Error('STALE_WINDOW')
          const live = db
            .prepare('SELECT id,first,last FROM block_v1 WHERE window=? AND retired=0')
            .all(window) as { id: number; first: number; last: number }[]
          const ids = new Set(live.map((row) => Number(row.id)))
          if (
            sources.some((id) => !ids.has(id)) ||
            live.some(
              (row) =>
                !sources.includes(Number(row.id)) &&
                Number(row.first) <= to &&
                from <= Number(row.last),
            )
          )
            throw Error('STALE_COMPACTION')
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
    cached.set(window, { session, archive: value })
    return value
  }
  function discard(session?: string) {
    if (session === undefined) {
      cached.clear()
      return
    }
    for (const [id, item] of cached) if (item.session === session) cached.delete(id)
  }
  function noteUsage(window: number, size: number, room: number) {
    db.prepare(
      `INSERT INTO history_usage_v1(window,used,room)
       SELECT id,?,? FROM window_v1 WHERE id=?
       ON CONFLICT(window) DO UPDATE SET used=excluded.used,room=excluded.room
       WHERE used<>excluded.used OR room<>excluded.room`,
    ).run(size, room, window)
  }
  function contextUsage(session: string) {
    const row = db
      .prepare(
        `SELECT used,room FROM history_usage_v1 JOIN window_v1 ON window_v1.id=history_usage_v1.window
       WHERE space=? AND session=? AND audience='owner'`,
      )
      .get(space, session)
    return row && { used: Number(row.used), limit: Number(row.room) }
  }
  return {
    open,
    archive,
    noteUsage,
    contextUsage,
    discard,
    close(session: string) {
      discard(session)
      closeWindows(db, space, session)
    },
  }
}
