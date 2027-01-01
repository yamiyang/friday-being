// Only a bundled sibling or a sibling global installation can supply the channel.
export function pluginLocations(entry: string): string[] {
  if (entry.endsWith('/dist/being.mjs')) return [new URL('./channel.mjs', entry).href]
  const layout =
    /^(.*?\/node_modules\/)(?:friday-being\/node_modules\/)?@kinyo\/being\/bin\/friday-being\.mjs$/.exec(
      entry,
    )
  if (!layout) return []
  return ['@kinyo/chat', 'friday-chat/node_modules/@kinyo/chat'].map(
    (folder) => layout[1] + folder + '/dist/channel.mjs',
  )
}
