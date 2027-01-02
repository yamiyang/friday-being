import type { BeingPlugin } from './plugins.js'
import type { Vault } from './vault.js'
import type { ChannelSync, ChannelAdapter } from './online.js'
import type { Social } from './social.js'
import { randomUUID } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { privateRoot, type Submission, type TurnKey } from './runtime.js'
import type { openRuntime, Event, Reply, Provider } from './client.js'
type Runtime = ReturnType<typeof openRuntime>
type Control =
  | ChannelSync
  | { op: 'mailbox'; name: string; action: 'enroll' | 'unenroll' | 'channels-status' }
  | { op: 'hasChannels' }
  | { op: 'relay'; path: string }
  | { op: 'ping' }
  | { op: 'shutdown' }
  | { op: 'recent'; name: string }
  | { op: 'submit'; input: Submission }
  | { op: 'delivered'; task: TurnKey; token: string; id: string; value?: string }
  | { op: 'read'; task: TurnKey; after: number; token?: string }
  | { op: 'cancel'; task: TurnKey }
  | { op: 'approve'; task: TurnKey; id: string; allow: boolean }
  | { op: 'resolve'; task: TurnKey; note: string }
  | { op: 'forget'; name: string; session: string }
  | { op: 'sessions.list'; name: string }
  | {
      op: 'sessions.read'
      name: string
      session: string
      view?: 'owner' | 'thread' | 'all'
      threadId?: string
    }
  | { op: 'sessions.threads'; name: string; session: string }
  | { op: 'sessions.threads.close'; name: string; session: string; threadId: string }
  | { op: 'sessions.stop'; name: string; session: string }
  | { op: 'sessions.interject'; name: string; session: string; text: string; to?: string }
  | { op: 'sessions.rename'; name: string; session: string; title: string }
  | { op: 'lifecycle.status'; name?: string }
  | { op: 'lifecycle.focus'; name: string }
  | { op: 'being.delete'; name: string }
type Response<T extends Control> = T extends { op: 'mailbox' }
  ? Awaited<ReturnType<Runtime['channels']['mailbox']>>
  : T extends ChannelSync
    ? Awaited<ReturnType<Runtime['channels']['sync']>>
    : T extends { op: 'relay' }
      ? string
      : T extends { op: 'read' }
        ? NonNullable<ReturnType<Runtime['read']>> | null
        : T extends { op: 'recent' }
          ? ReturnType<Runtime['recent']>
          : T extends { op: 'ping' }
            ? string
            : T extends { op: 'sessions.list' }
              ? ReturnType<Runtime['sessions']['list']>
              : T extends { op: 'sessions.read' }
                ? ReturnType<Runtime['sessions']['read']>
                : T extends { op: 'sessions.threads' }
                  ? ReturnType<Runtime['sessions']['threads']>
                  : T extends { op: 'sessions.threads.close' }
                    ? ReturnType<Runtime['sessions']['closeThread']>
                : T extends { op: 'sessions.stop' }
                  ? boolean
                  : T extends { op: 'sessions.interject' }
                    ? ReturnType<Runtime['sessions']['interject']>
                    : T extends { op: 'sessions.rename' }
                      ? ReturnType<Runtime['sessions']['rename']>
                      : T extends { op: 'lifecycle.status' }
                        ? ReturnType<Runtime['lifecycleStatus']>
                        : T extends { op: 'lifecycle.focus' }
                          ? ReturnType<Runtime['lifecycleFocus']>
                          : T extends { op: 'being.delete' }
                            ? Awaited<ReturnType<Runtime['deleteBeing']>>
                            : boolean
const protocol = 'being/1'
const MAX_FRAME = 2 ** 24
function path(home: string) {
  const file = join(privateRoot(home), 'r.sock')
  if (Buffer.byteLength(file) > 102) throw Error('SOCKET_PATH_TOO_LONG')
  return file
}
function dispatch(rt: Runtime, request: string, shutdown: () => void) {
  const { version, command: c } = JSON.parse(request) as { version: string; command: Control }
  if (version !== protocol) throw Error('INCOMPATIBLE_RUNTIME')
  switch (c.op) {
    case 'mailbox':
      return rt.channels.mailbox(c.name, c.action)
    case 'hasChannels':
      return rt.channels.available
    case 'relay':
      return rt.channels.relay(c.path)
    case 'channels':
      return rt.channels.sync(c)
    case 'shutdown':
      if (rt.busy()) return false
      shutdown()
      return true
    case 'ping':
      return protocol
    case 'recent':
      return rt.recent(c.name)
    case 'submit':
      void rt.submit(c.input).catch(() => {})
      return true
    case 'delivered':
      return rt.delivered(c.task, c.token, c.id, c.value)
    case 'read':
      return rt.read(c.task, c.after, c.token) ?? null
    case 'approve':
      return rt.approve(c.task, c.id, c.allow)
    case 'cancel':
      return rt.cancel(c.task)
    case 'resolve':
      return rt.resolve(c.task, c.note)
    case 'forget':
      rt.forget(c.name, c.session)
      return true
    case 'sessions.list':
      return rt.sessions.list(c.name)
    case 'sessions.read':
      return rt.sessions.read(c.name, c.session, {
        ...(c.view ? { view: c.view } : {}),
        ...(c.threadId ? { threadId: c.threadId } : {}),
      })
    case 'sessions.threads':
      return rt.sessions.threads(c.name, c.session)
    case 'sessions.threads.close':
      return rt.sessions.closeThread(c.name, c.session, c.threadId)
    case 'sessions.stop':
      return rt.sessions.stop(c.name, c.session)
    case 'sessions.interject':
      return rt.sessions.interject(c.name, c.session, c.text, c.to)
    case 'sessions.rename':
      return rt.sessions.rename(c.name, c.session, c.title)
    case 'lifecycle.status':
      return rt.lifecycleStatus(c.name)
    case 'lifecycle.focus':
      return rt.lifecycleFocus(c.name)
    case 'being.delete':
      return rt.deleteBeing(c.name)
    default:
      throw Error('BAD_REQUEST')
  }
}
export function listener(open: typeof openRuntime) {
  return async function listenRuntime(
    home: string,
    env: NodeJS.ProcessEnv,
    transport: NonNullable<Provider['transport']>,
    plugins?: ChannelAdapter | readonly BeingPlugin[],
    vault?: Vault,
  ) {
    const file = path(home)
    const rt = open(home, env, transport, plugins, vault)
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      let data = ''
      socket.setTimeout(5000, () => socket.destroy())
      socket
        .setEncoding('utf8')
        .on('error', () => socket.destroy())
        .on('data', (chunk) => {
          data += chunk
          if (data.length > MAX_FRAME) socket.destroy()
        })
        .once('end', async () => {
          try {
            socket.end(JSON.stringify({ value: await dispatch(rt, data, close) }))
          } catch (error) {
            socket.end(
              JSON.stringify({ error: error instanceof Error ? error.message : 'BAD_REQUEST' }),
            )
          }
        })
    })
    try {
      await rt.channels.restore()
      // Only the exclusive journal owner can remove an orphaned socket.
      const previous = lstatSync(file, { throwIfNoEntry: false })
      if (previous) {
        if (!previous.isSocket()) throw Error('INVALID_SOCKET')
        unlinkSync(file)
      }
      await new Promise<void>((resolve, reject) =>
        server.once('error', reject).listen(file, resolve),
      )
      chmodSync(file, 0o600)
    } catch (error) {
      await rt.close()
      throw error
    }
    const tick = () => {
      try {
        rt.tick()
      } catch {
        /* A busy store will be checked at the next tick. */
      }
    }
    tick()
    const timer = setInterval(tick, 60000)
    let closed: Promise<void> | undefined
    function close() {
      return (closed ??= shutdown())
    }
    async function shutdown() {
      clearInterval(timer)
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rt.close()
    }
    return { close }
  }
}
export function runtimeClient(home: string) {
  const file = path(home)
  async function call<T extends Control>(command: T): Promise<Response<T>> {
    const body = JSON.stringify({ version: protocol, command })
    const socket = createConnection(file)
    let response = ''
    socket.setTimeout(10000, () => socket.destroy(Error('RUNTIME_TIMEOUT')))
    socket.setEncoding('utf8').end(body)
    for await (const chunk of socket) response += chunk
    const result = JSON.parse(response)
    if (result.error) throw Error(result.error)
    return result.value
  }
  async function follow(
    task: TurnKey,
    emit: (event: Event) => void,
    signal: AbortSignal,
    channel?: Social,
    token?: string,
  ): Promise<Reply> {
    let after = 0
    const { name, session, id } = task
    task = { name, session, id }
    while (!signal.aborted) {
      const snapshot = await call({ op: 'read', task, after, token })
      if (!snapshot) throw Error('NOT_FOUND')
      for (const event of snapshot.events) emit(event)
      if (snapshot.delivery) {
        const { name, context, args } = snapshot.delivery
        let value: string | undefined
        try {
          value = await channel!.tools.tools
            .find((t) => t.name === name)!
            .execute(args, { ...context, signal })
        } catch {
          /* Undeliverable calls are reported to the original run. */
        }
        await call({ op: 'delivered', task, token: token!, id: context.executionId, value })
      }
      if (snapshot.reply) return snapshot.reply
      after = snapshot.cursor
      await wait(35)
    }
    const detached = signal.reason === 'DISCONNECTED'
    if (!detached) await call({ op: 'cancel', task })
    return { type: 'error', code: detached ? 'DISCONNECTED' : 'STOP', text: '' }
  }
  return {
    call,
    follow,
    lifecycle: {
      status: (name?: string) => call({ op: 'lifecycle.status', ...(name ? { name } : {}) }),
      focus: (name: string) => call({ op: 'lifecycle.focus', name }),
    },
    being: {
      delete: (name: string) => call({ op: 'being.delete', name }),
    },
    sessions: {
      list: (name: string) => call({ op: 'sessions.list', name }),
      read: (
        name: string,
        session: string,
        options?: { view?: 'owner' | 'thread' | 'all'; threadId?: string },
      ) =>
        call({
          op: 'sessions.read',
          name,
          session,
          ...(options?.view ? { view: options.view } : {}),
          ...(options?.threadId ? { threadId: options.threadId } : {}),
        }),
      threads: (name: string, session: string) => call({ op: 'sessions.threads', name, session }),
      closeThread: (name: string, session: string, threadId: string) =>
        call({ op: 'sessions.threads.close', name, session, threadId }),
      stop: (name: string, session: string) => call({ op: 'sessions.stop', name, session }),
      interject: (name: string, session: string, text: string, to?: string) =>
        call({ op: 'sessions.interject', name, session, text, ...(to ? { to } : {}) }),
      rename: (name: string, session: string, title: string) =>
        call({ op: 'sessions.rename', name, session, title }),
    },
    async send(
      input: Submission,
      emit: (event: Event) => void,
      signal: AbortSignal,
      channel?: Social,
    ) {
      const token = randomUUID()
      if (channel)
        input = {
          ...input,
          channel: {
            token,
            tools: [...channel.tools.tools],
            targets: Object.fromEntries(
              channel.contacts().map(({ id }) => [id, channel.recipient(id)]),
            ),
          },
        }
      await call({ op: 'submit', input })
      return follow(input, emit, signal, channel, token)
    },
  }
}

export async function ensureRuntime(home: string, launch: () => void | Promise<void>) {
  const client = runtimeClient(home)
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await client.call({ op: 'ping' })) !== protocol) throw Error('INCOMPATIBLE_RUNTIME')
      return client
    } catch (error) {
      if (
        attempt >= 80 ||
        !['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code!)
      )
        throw error
      if (!attempt) await launch()
      await wait(25)
    }
  }
}
