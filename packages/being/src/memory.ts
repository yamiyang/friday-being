import { digest, text, type initialize, type Note } from './store.js'
import { rank } from './graph.js'

export interface View {
  session: string
  audience: 'owner' | 'team'
}
type Store = ReturnType<typeof initialize>
export function memory(store: Store, notes: readonly Note[] = []) {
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
  function project(view: View, query: string) {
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
    const ranked = rank(nodes, personal && profile.team ? store.links() : [], spaces, query)
    const selected = ranked.slice(0, 12)
    const mounted = ranked.find((n) => n.space === 'team')
    if (mounted && !selected.includes(mounted)) selected[11] = mounted
    const refs = new Map(
      selected.map((n) => [n.key, digest(version, n.key, n.revision).slice(0, 24)]),
    )
    return selected.map((n) => ({
      entry: {
        ref: refs.get(n.key)!,
        space: n.space,
        label: n.label,
        status: n.status,
        related: n.related.filter((k) => refs.has(k)).map((k) => refs.get(k)!),
      },
      id: n.id,
      revision: n.revision,
    }))
  }
  return {
    directory(view: View, query: string) {
      return project(view, query).map((n) => n.entry)
    },
    recall(view: View, query: string, ref: string) {
      const hit = project(view, query).find((n) => n.entry.ref === ref)
      if (!hit) throw Error('UNAVAILABLE')
      const note =
        hit.entry.space === 'team' ? rules.get(hit.id)! : store.evidence(hit.id, hit.revision)
      return { ...note }
    },
    associate(id: string, target: string, expected: number) {
      if (!rules.has(target)) throw Error('UNAVAILABLE')
      store.link(id, target, expected)
    },
  }
}
