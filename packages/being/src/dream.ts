import type { DatabaseSync } from 'node:sqlite'
import type { Edge } from './graph.js'

function topics(label: string) {
  const result = new Set<string>()
  const normalized = label.normalize('NFKC').toLowerCase()
  for (const match of normalized.matchAll(/[\p{Script=Han}]+|[a-z0-9]{3,}/gu)) {
    const word = match[0]
    if (/^[a-z0-9]/.test(word)) result.add(word)
    else for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1))
  }
  return result
}

export function dreamLinks<T>(items: readonly { id: T; label: string }[]) {
  const notes = items.slice(0, 64).map(({ id, label }) => ({ id, words: topics(label), degree: 0 }))
  const links: [T, T][] = []
  for (const [i, a] of notes.entries()) {
    for (const b of notes.slice(i + 1)) {
      if (a.degree >= 3) break
      if (b.degree >= 3 || ![...a.words].some((w) => b.words.has(w))) continue
      links.push([a.id, b.id])
      a.degree++
      b.degree++
    }
  }
  return links
}

export function dreaming(db: DatabaseSync, key: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS dream_v1 (
    space TEXT, a INTEGER,b INTEGER,PRIMARY KEY(space,a,b)) STRICT`)
  // The caller owns the sleep transaction. Link immutable revisions only.
  function consolidate() {
    const notes = db
      .prepare('SELECT revision,label FROM notes WHERE space=? ORDER BY revision DESC LIMIT 64')
      .all(key)
      .map((n) => ({ id: Number(n.revision), label: String(n.label) }))
    db.prepare('DELETE FROM dream_v1 WHERE space=?').run(key)
    const add = db.prepare('INSERT INTO dream_v1 VALUES(?,?,?)')
    for (const [a, b] of dreamLinks(notes)) add.run(key, a, b)
  }
  function edges(): Edge[] {
    return db
      .prepare(
        `SELECT a.id AS left_id,b.id AS right_id FROM dream_v1 d
       JOIN notes a ON a.space=d.space AND a.revision=d.a
       JOIN notes b ON b.space=d.space AND b.revision=d.b WHERE d.space=?`,
      )
      .all(key)
      .map((r) => ({
        from: 'private:' + r.left_id,
        to: 'private:' + r.right_id,
        space: 'private',
        weight: 0.25,
      }))
  }
  return { edges, consolidate }
}
