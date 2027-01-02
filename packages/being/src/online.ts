import type { pluginRegistry } from './plugins.js'
import type { enrollment } from './vault.js'
import type { Connection, ConnectOptions, openLibrary, Provider } from './client.js'
import type { Submission } from './runtime.js'
import { digest, text } from './store.js'

/** A trusted host supplies transport bindings at launch. IPC never selects executable code. */
export interface ChannelAdapter {
  relay(path: string): Promise<string>
  open(config: unknown): ConnectOptions | Promise<ConnectOptions>
  close(): Promise<void>
}
type Entry = Pick<Submission, 'identity' | 'model' | 'cwd' | 'localExec' | 'criticTokens'> & {
  config: unknown
  noBody?: boolean
}
export interface ChannelSync {
  op: 'channels'
  scope: string
  owner: string
  entries: readonly Entry[]
  settle?: { name: string; contact: string; task: string; succeeded: boolean; text: string }
}
type Store = ReturnType<typeof openLibrary>
type Link = {
  entry: Entry
  scope: string
  owner: string
  binding: string
  actor: ReturnType<Store['open']>
  relayReady?: () => boolean
  connection: Connection
  close(): Promise<void>
}

export function online(
  adapter: ChannelAdapter | undefined,
  transport: NonNullable<Provider['transport']>,
  store: (entry: Entry) => Store,
  saved: ReturnType<typeof enrollment>,
  tools: ReturnType<typeof pluginRegistry>['tools'],
  trace: (name: string, type: string, data: Record<string, unknown>) => void,
) {
  const links = new Map<string, Link>()
  let tail: Promise<unknown> = Promise.resolve()
  function plugin() {
    if (!adapter) throw Error('NO_CHANNEL_ADAPTER')
    return adapter
  }
  async function sync({ scope, owner, entries, settle }: ChannelSync, restoring = false) {
    const host = plugin()
    const wanted = new Map(
      entries.map((e) => [text(e.identity.name), { entry: e, binding: digest(owner, e) }]),
    )
    if (!restoring) saved.invalidate(scope, wanted)
    // Retire the previous device before accepting a replacement, including an empty roster.
    for (const [name, link] of links) {
      if (!restoring && link.scope === scope && link.binding !== wanted.get(name)?.binding) {
        links.delete(name)
        await link.close()
      }
    }
    const status = []
    for (const [name, { entry, binding }] of wanted) {
      let link = links.get(name)
      if (link && link.scope !== scope) throw Error('ALREADY_CONNECTED')
      if (!link) {
        const library = store(entry)
        try {
          const actor = library.open(
            entry.identity,
            entry.model && { ...entry.model },
            undefined,
            transport,
            undefined,
            (type, data) => trace(name, type, data),
          )
          const options = await host.open(entry.config)
          const connection = await actor.connect({
            ...options,
            ownerTools: () => tools({ name, device: owner }),
          })
          link = {
            relayReady: options.relayReady,
            entry,
            scope,
            owner,
            binding,
            actor,
            connection,
            close: () => actor.drain().finally(library.close),
          }
          links.set(name, link)
        } catch (error) {
          library.close()
          throw error
        }
      }
      if (settle?.name === name)
        await link.connection.settle(settle.contact, settle.task, settle.succeeded, settle.text)
      status.push({
        name,
        relayReady: link.relayReady?.(),
        tools: link.actor.tools,
        uncertain: link.connection.uncertain(),
      })
    }
    return status
  }
  return {
    restore: () => saved.restore((update) => sync(update, true)),
    async mailbox(name: string, action: 'channels-status' | 'enroll' | 'unenroll') {
      await tail
      const link = links.get(name)
      const id = saved.identity(name)
      if (action === 'enroll') {
        if (!link) throw Error('NOT_CONNECTED')
        saved.save(id, link.binding, {
          op: 'channels',
          scope: link.scope,
          owner: link.owner,
          entries: [link.entry],
        })
      }
      if (action === 'unenroll') saved.remove(id)
      const enrolled = saved.has(id)
      return {
        id,
        name,
        providerConfigured: !!link?.entry.model,
        relayReady: link?.relayReady?.(),
        connected: !!link,
        enrolled,
        locked: enrolled && !link,
      }
    },
    available: !!adapter,
    busy: () => [...links.values()].some((link) => link.actor.receiving),
    receiving: (name: string) => links.get(name)?.actor.receiving,
    activity: (name: string) => links.get(name)?.actor.activity,
    async retire(name: string) {
      const link = links.get(name)
      if (!link) return
      links.delete(name)
      await link.close()
    },
    relay: (path: string) => plugin().relay(path),
    sync(update: ChannelSync) {
      const result = tail.then(() => sync(update))
      tail = result.catch(() => {})
      return result
    },
    owner: (name: string) => links.get(name)?.owner,
    channel(name: string, device?: string) {
      const link = links.get(name)
      if (link && (!device || device === link.owner)) return link.actor.channel
    },
    async close() {
      await tail
      await Promise.all([...links.values()].map((link) => link.close()))
      links.clear()
      await adapter?.close()
    },
  }
}
