import {
  createHttpServer,
  discover,
  httpTransport,
  type AgentCard,
  type Send,
} from '@kinyo/harness/a2a'
import type { Channel, ChannelPort } from './social.js'

export interface WebPeer {
  /** Where the public Agent Card lives. Requests never leave this origin. */
  origin: string
  /** Credentials for this agent only. */
  headers?: Record<string, string>
}
export interface WebOptions {
  name: string
  /** Network access of the host. It also blocks private addresses. */
  send: Send
  peer(contact: string): WebPeer | undefined
  /** Accept requests from other agents. Without it the channel only calls out. */
  serve?: {
    name: string
    url: string
    /** Return the contact that owns this credential. */
    authenticate(request: Request): string | undefined | Promise<string | undefined>
  }
}
export interface WebChannel extends Channel {
  handle(request: Request): Promise<Response>
}

function card(name: string, url: string): AgentCard {
  return {
    name,
    description: 'A personal agent that talks with its contacts.',
    version: '1',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: 'conversation',
        name: 'Conversation',
        description: 'Answers text messages from known contacts.',
        tags: ['chat'],
      },
    ],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  }
}

/** Standard A2A over HTTPS. The operator at the other end can read every message. */
export function webChannel({ name, send, peer, serve }: WebOptions): WebChannel {
  let port: ChannelPort | undefined
  const known = new Map<string, ReturnType<typeof discover>>()
  function locate(origin: string, signal: AbortSignal) {
    const found = known.get(origin) ?? discover(origin, { send, signal })
    known.set(origin, found)
    found.catch(() => known.delete(origin))
    return found
  }
  const server =
    serve &&
    createHttpServer({
      rpc: (body, { principal, version, signal }) =>
        port!.receive(principal, body, version, signal),
      card: card(serve.name, serve.url),
      authenticate: serve.authenticate,
    })
  return {
    name,
    endToEnd: false,
    start(own) {
      port = own
      return () => {
        port = undefined
      }
    },
    async *call(contact, body, signal) {
      const target = peer(contact)
      if (!target) throw Error('UNKNOWN_CONTACT')
      const { card, url, tenant } = await locate(target.origin, signal)
      if (new URL(url).origin !== new URL(target.origin).origin) throw Error('UNTRUSTED_ENDPOINT')
      const request = JSON.parse(body)
      // Without streaming the same result arrives once, at the end.
      if (request.method === 'SendStreamingMessage' && !card.capabilities.streaming)
        request.method = 'SendMessage'
      request.params.tenant = tenant
      yield* httpTransport({ url, send, headers: target.headers })(JSON.stringify(request), signal)
    },
    async handle(request) {
      if (!server || !port) return new Response(null, { status: 503 })
      try {
        return await server(request)
      } catch {
        return new Response(null, { status: 403 })
      }
    },
  }
}
