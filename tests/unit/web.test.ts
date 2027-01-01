import { expect, test, vi } from 'vitest'
import { createClient, type AgentCard } from '@kinyo/harness/a2a'
import { webChannel, type WebOptions } from '../../packages/being/src/web.js'
import type { ChannelPort } from '../../packages/being/src/social.js'

const signal = new AbortController().signal
const origin = 'https://shop.example'
const task = { id: 't', status: { state: 'TASK_STATE_COMPLETED' } }
const message = { messageId: 'm', role: 'ROLE_USER' as const, parts: [{ text: 'hi' }] }
function remoteCard(extra: Partial<AgentCard> = {}, url = origin + '/rpc', tenant?: string) {
  return {
    name: 'Shop',
    description: 'A shop',
    version: '1',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant }],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 's', name: 's', description: 's', tags: ['s'] }],
    ...extra,
  }
}
function shop(card = remoteCard()) {
  const requests: { url: string; auth: string | null; body: any }[] = []
  const send = vi.fn(async (request: Request) => {
    const body = request.method === 'POST' ? JSON.parse(await request.text()) : undefined
    requests.push({ url: request.url, auth: request.headers.get('authorization'), body })
    if (!body) return Response.json(card)
    const text = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { task } })
    return body.method === 'SendStreamingMessage'
      ? new Response(`data: ${text}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : new Response(text, { headers: { 'content-type': 'application/json' } })
  })
  return { send, requests }
}
const contacts: WebOptions['peer'] = (id) =>
  id === 'shop' ? { origin, headers: { authorization: 'Bearer key' } } : undefined
const outbound = (send: WebOptions['send']) => webChannel({ name: 'web', send, peer: contacts })
const client = (channel: ReturnType<typeof webChannel>, id = 'shop') =>
  createClient((body) => channel.call(id, body, signal))
async function collect<T>(items: AsyncIterable<T>) {
  const all: T[] = []
  for await (const item of items) all.push(item)
  return all
}

test('a third-party agent is called with its own credential and is never called encrypted', async () => {
  const { send, requests } = shop()
  const channel = outbound(send)
  expect(channel.endToEnd).toBe(false)
  expect(channel.authorize).toBeUndefined()
  await channel.start({} as ChannelPort)
  for (let i = 0; i < 2; i++)
    expect(await collect(client(channel).stream({ message }))).toMatchObject([{ task }])
  expect(requests.map(({ url, auth }) => [url, auth])).toEqual([
    [origin + '/.well-known/agent-card.json', null],
    [origin + '/rpc', 'Bearer key'],
    [origin + '/rpc', 'Bearer key'],
  ])
  await expect(client(channel, 'nobody').send({ message })).rejects.toThrow('UNKNOWN_CONTACT')
})

test('agents without streaming get a plain request and agents with a tenant get its name', async () => {
  const { send, requests } = shop(remoteCard({ capabilities: {} }, origin + '/rpc', 'north'))
  expect(await collect(client(outbound(send)).stream({ message }))).toMatchObject([{ task }])
  expect(requests[1]!.body).toMatchObject({ method: 'SendMessage', params: { tenant: 'north' } })
})

test('a card cannot send the credential to another origin', async () => {
  const { send, requests } = shop(remoteCard({}, 'https://evil.example/rpc'))
  await expect(client(outbound(send)).send({ message })).rejects.toThrow('UNTRUSTED_ENDPOINT')
  expect(requests).toHaveLength(1)
})

test('a failed discovery is tried again on the next call', async () => {
  const { send } = shop()
  send.mockResolvedValueOnce(new Response(null, { status: 503 }))
  const agent = client(outbound(send))
  await expect(agent.send({ message })).rejects.toThrow('HTTP_503')
  expect(await agent.send({ message })).toMatchObject({ task })
})

function inbound() {
  const receive = vi.fn<ChannelPort['receive']>(async (_, body) => {
    const { id } = JSON.parse(body)
    return JSON.stringify({ jsonrpc: '2.0', id, result: { task } })
  })
  const channel = webChannel({
    name: 'web',
    send: vi.fn(),
    peer: contacts,
    serve: {
      name: 'River',
      url: 'https://me.example/a2a/river',
      authenticate: (request) =>
        request.headers.get('authorization') === 'Bearer shop' ? 'shop' : undefined,
    },
  })
  const port = { receive, authorize: vi.fn() }
  const post = (token: string, body = '{"jsonrpc":"2.0","id":1,"method":"GetTask"}') =>
    channel.handle(
      new Request('https://me.example/a2a/river', {
        method: 'POST',
        body,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'a2a-version': '1.0',
        },
      }),
    )
  return { channel, port, receive, post }
}

test('a known third-party agent can start a conversation', async () => {
  const { channel, port, receive, post } = inbound()
  expect((await post('shop')).status).toBe(503)
  const stop = await channel.start(port)
  const response = await post('shop')
  expect(await response.json()).toMatchObject({ result: { task } })
  expect(receive).toHaveBeenCalledExactlyOnceWith(
    'shop',
    expect.stringContaining('GetTask'),
    '1.0',
    expect.any(AbortSignal),
  )
  expect((await post('wrong')).status).toBe(401)
  receive.mockRejectedValueOnce(Error('UNKNOWN_CONTACT'))
  expect((await post('shop')).status).toBe(403)
  await stop()
  expect((await post('shop')).status).toBe(503)
})

test('the public card describes the entry point and nothing private', async () => {
  const { channel, port } = inbound()
  await channel.start(port)
  const response = await channel.handle(
    new Request('https://me.example/.well-known/agent-card.json'),
  )
  const card = (await response.json()) as AgentCard
  const { send } = shop(card)
  const peer = () => ({ origin: 'https://me.example' })
  const caller = webChannel({ name: 'web', send, peer })
  expect(await client(caller).send({ message })).toMatchObject({ task })
  expect(card).toMatchObject({ name: 'River', capabilities: { streaming: true } })
  expect(JSON.stringify(card)).not.toMatch(/"persona"|memory|fs\.|tool/i)
})

test('a host that does not serve refuses every request', async () => {
  const { send } = shop()
  const channel = outbound(send)
  await channel.start({} as ChannelPort)
  expect((await channel.handle(new Request('https://me.example/'))).status).toBe(503)
})
