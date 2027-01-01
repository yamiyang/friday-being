import type { Connection, ConnectOptions, openLibrary, Provider } from './client.js'
import type { Submission } from './runtime.js'
import { digest, text } from './store.js'

/** A trusted host supplies transport bindings at launch. IPC never selects executable code. */
export interface ChannelAdapter {
  relay(path: string): Promise<string>
  open(config: unknown): ConnectOptions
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
  scope: string
  owner: string
  binding: string
  actor: ReturnType<Store['open']>
  connection: Connection
  close(): Promise<void>
}

export function online(
  adapter: ChannelAdapter | undefined,
  transport: NonNullable<Provider['transport']>,
  store: (entry: Entry) => Store,
) {
  const links = new Map<string, Link>()
  let tail: Promise<unknown> = Promise.resolve()
  function plugin() {
    if (!adapter) throw Error('NO_CHANNEL_ADAPTER')
    return adapter
  }
  async function sync({ scope, owner, entries, settle }: ChannelSync) {
    const host = plugin()
    const wanted = new Map(
      entries.map((e) => [text(e.identity.name), { entry: e, binding: digest(owner, e) }]),
    )
    // Retire the previous device before accepting a replacement, including an empty roster.
    for (const [name, link] of links) {
      if (link.scope === scope && link.binding !== wanted.get(name)?.binding) {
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
          const actor = library.open(entry.identity, { ...entry.model, transport })
          const connection = await actor.connect(host.open(entry.config))
          link = {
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
      status.push({ name, tools: link.actor.tools, uncertain: link.connection.uncertain() })
    }
    return status
  }
  return {
    available: !!adapter,
    busy: () => [...links.values()].some((link) => link.actor.receiving),
    receiving: (name: string) => links.get(name)?.actor.receiving,
    relay: (path: string) => plugin().relay(path),
    sync(update: ChannelSync) {
      const result = tail.then(() => sync(update))
      tail = result.catch(() => {})
      return result
    },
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
