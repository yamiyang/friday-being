export interface Topic {
  key: string
  space: string
  label: string
  revision?: number
}
export interface Edge {
  space: string
  from: string
  to: string
  weight: number
}

// Filter both endpoints before computing denominators. Private associations
// never change the activation received by another person's visible neighbors.
export function rank<T extends Topic>(
  nodes: T[],
  edges: Edge[],
  spaces: Set<string>,
  query: string,
) {
  const visible = nodes.filter((n) => spaces.has(n.space))
  const graph = new Map(visible.map((n) => [n.key, new Map<string, number>()]))
  for (const edge of edges) {
    if (!spaces.has(edge.space) || !graph.has(edge.from) || !graph.has(edge.to)) continue
    graph.get(edge.from)!.set(edge.to, edge.weight)
    graph.get(edge.to)!.set(edge.from, edge.weight)
  }
  const scores = new Map(visible.map((n) => [n.key, 0]))
  for (const node of visible) {
    if (!query.toLowerCase().includes(node.label.toLowerCase())) continue
    scores.set(node.key, scores.get(node.key)! + 1)
    const neighbors = graph.get(node.key)!
    const total = [...neighbors.values()].reduce((sum, w) => sum + w, 0)
    for (const [key, weight] of neighbors)
      scores.set(key, scores.get(key)! + 0.6 * (weight / total))
  }
  return visible
    .map((n) => ({
      ...n,
      score: scores.get(n.key)!,
      related: [...graph.get(n.key)!.keys()].sort(),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.revision ?? 0) - (a.revision ?? 0) ||
        a.key.localeCompare(b.key, 'en'),
    )
}
