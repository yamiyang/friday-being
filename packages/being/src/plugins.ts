import type { ToolProvider } from '@kinyo/harness'
import type { ChannelAdapter } from './online.js'

export interface PluginContext {
  readonly name: string
  readonly device?: string
}

/** Trusted host extensions are loaded at startup. Requests carry no executable code. */
export interface BeingPlugin {
  readonly id: string
  readonly channel?: ChannelAdapter
  tools?(context: PluginContext): ToolProvider | undefined
  close?(): void | Promise<void>
}

export function pluginRegistry(input: ChannelAdapter | readonly BeingPlugin[] | undefined) {
  const plugins = Array.isArray(input) ? (input as readonly BeingPlugin[]) : []
  let channel = Array.isArray(input) ? undefined : (input as ChannelAdapter | undefined)
  const ids = new Set<string>()
  for (const plugin of plugins) {
    if (ids.has(plugin.id)) throw Error('DUPLICATE_PLUGIN')
    ids.add(plugin.id)
    if (plugin.channel) {
      if (channel) throw Error('DUPLICATE_CHANNEL_ADAPTER')
      channel = plugin.channel
    }
  }
  return {
    channel,
    tools(context: PluginContext) {
      return plugins.flatMap((plugin) => {
        const provider = plugin.tools?.(context)
        return provider ? [provider] : []
      })
    },
    async close() {
      await Promise.allSettled(plugins.map(async (plugin) => plugin.close?.()))
    },
  }
}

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

type LaunchContext = { home: string; env: Record<string, string | undefined> }
type PluginModule = {
  createPlugins?: (host: LaunchContext) => readonly BeingPlugin[] | Promise<readonly BeingPlugin[]>
  createAdapter?: () => ChannelAdapter
}

export async function loadPlugins(
  entry: string,
  host: LaunchContext,
  exists: (url: string) => boolean,
  load: (url: string) => Promise<PluginModule>,
) {
  const paths: unknown = JSON.parse(host.env.FRIDAY_BEING_PLUGINS ?? '[]')
  if (
    !Array.isArray(paths) ||
    paths.some((path) => typeof path !== 'string' || !path.startsWith('file:///'))
  )
    throw Error('INVALID_PLUGIN_URL')
  const plugins: BeingPlugin[] = []
  for (const path of paths as string[]) {
    const module = await load(path)
    if (!module.createPlugins) throw Error('INVALID_PLUGIN_MODULE')
    plugins.push(...(await module.createPlugins(host)))
  }
  if (!plugins.some(({ channel }) => channel)) {
    const companion = pluginLocations(entry).find(exists)
    if (companion) {
      const module = await load(companion)
      if (module.createPlugins) plugins.push(...(await module.createPlugins(host)))
      else plugins.push({ id: 'channel', channel: module.createAdapter!() })
    }
  }
  return plugins
}
