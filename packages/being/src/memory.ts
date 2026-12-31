import { ToolFailure } from 'fridai-sdk'
import type { Strategy } from './psyche.js'
import { digest, text, type initialize, type Note } from './store.js'
import { rank, type Edge } from './graph.js'

export interface View {
  session: string
  audience: 'owner' | 'team'
}
type Store = ReturnType<typeof initialize>
export function memory(store: Store, notes: readonly Note[] = [], dreams: () => Edge[] = () => []) {
  const rules = new Map<string, Note>()
  for (const { id, label, detail, revision, source, status, proof, at } of notes) {
    if (rules.has(id) || status !== 'verified' || !Number.isSafeInteger(revision) || revision < 1)
      throw Error('INVALID_TEAM_NOTE')
    rules.set(text(id), {
      id,
      label: text(label),
      detail: text(detail, 4096),
      revision,
      source: text(source),
      status,
      proof: text(proof!),
      at,
    })
  }
  const catalog = digest([...rules.values()])
  function project(view: View, query: string, strategy: Strategy, focused: boolean) {
    const { audience, session } = view
    if (audience !== 'owner' && audience !== 'team') throw Error('INVALID_VIEW')
    const personal = audience === 'owner'
    const profile = store.profile()
    const version = digest(
      'directory@1',
      store.key,
      audience,
      text(session),
      profile.policy,
      profile.team ? catalog : null,
      personal ? profile.revision : 0,
    )
    const spaces = new Set<string>()
    const nodes: (Pick<Note, 'id' | 'label' | 'status' | 'revision'> & {
      key: string
      space: string
    })[] = []
    if (personal) {
      spaces.add('private')
      for (const note of store.notes())
        nodes.push({ ...note, space: 'private', key: 'private:' + note.id })
    }
    if (profile.team) {
      spaces.add('team')
      for (const rule of rules.values())
        nodes.push({ ...rule, key: 'team:' + rule.id, space: 'team' })
    }
    const edges = personal && profile.team ? store.links() : []
    if (personal) edges.push(...dreams())
    const ranked = rank(nodes, edges, spaces, query)
    if (personal && strategy !== 'direct') {
      const priority = strategy === 'verify' ? 'uncertain' : 'claim'
      // Extend attention once, through private nodes only. Explicit matches still win.
      const adjacent = new Set<string>()
      if (strategy === 'explore') {
        for (const node of ranked) {
          if (node.space === 'private' && node.score > 0)
            for (const key of node.related) adjacent.add(key)
        }
      }
      const reached = (node: (typeof ranked)[number]) =>
        node.space === 'private' && adjacent.has(node.key)
      ranked.sort(
        (a, b) =>
          b.score - a.score ||
          Number(reached(b)) - Number(reached(a)) ||
          Number(b.status === priority) - Number(a.status === priority),
      )
    }
    // A narrow focus drops only filler. Preserve matches and the mounted team slot.
    const mounted = ranked.find((n) => n.space === 'team')
    const selected = ranked.slice(0, 12).filter((n, i) => !focused || i < 6 || n.score > 0)
    if (mounted && !selected.includes(mounted)) {
      const last = selected.length - 1
      if (selected.length < 12 && selected[last]!.score > 0) selected.push(mounted)
      else selected[last] = mounted
    }
    const refs = new Map(
      selected.map((n) => [n.key, digest(version, n.key, n.revision).slice(0, 24)]),
    )
    return selected.map((n) => ({
      entry: {
        ref: refs.get(n.key)!,
        space: n.space,
        label: n.label,
        status: n.status,
        tentative: n.related
          .filter((k) => n.space === 'private' && k.startsWith('private:') && refs.has(k))
          .map((k) => refs.get(k)!),
        related: n.related.filter((k) => refs.has(k)).map((k) => refs.get(k)!),
      },
      id: n.id,
      revision: n.revision,
    }))
  }
  return {
    directory(view: View, query: string, strategy: Strategy = 'direct', focused = false) {
      return project(view, query, strategy, focused).map((n) => n.entry)
    },
    recall(
      view: View,
      query: string,
      ref: string,
      strategy: Strategy = 'direct',
      onPrivateRead?: (revision: number) => void,
      focused = false,
    ) {
      const current = project(view, query, strategy, focused)
      const hit = current.find((n) => n.entry.ref === ref)
      if (!hit) throw new ToolFailure('UNAVAILABLE')
      const note =
        hit.entry.space === 'team' ? rules.get(hit.id)! : store.evidence(hit.id, hit.revision)
      if (hit.entry.space === 'private') {
        onPrivateRead?.(note.revision)
        if (strategy === 'verify') {
          // Cite other visible statuses without opening or endorsing another record.
          const otherRecords = current
            .filter(
              ({ entry }) =>
                entry.space === 'private' &&
                entry.status !== note.status &&
                entry.label.toLowerCase() === note.label.toLowerCase(),
            )
            .map(({ entry }) => ({ ref: entry.ref, status: entry.status }))
          if (otherRecords.length) return { ...note, otherRecords }
        }
      }
      return { ...note }
    },
    associate(id: string, target: string, expected: number) {
      if (!rules.has(target)) throw Error('UNAVAILABLE')
      store.link(id, target, expected)
    },
  }
}
