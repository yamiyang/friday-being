import { expect, test, vi, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as client from '../../packages/being/src/client.js'

const model = { baseURL: 'https://example.invalid', apiKey: 'fixture-key', model: 'tiny' }
const identity = { name: 'Rio', gender: '', persona: 'reader' }
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'stopped-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const transport = vi.fn<typeof fetch>()
  const open = () => client.openRuntime(dir, { FRIDAY_BEING_CRITIC_TOKENS: '0' }, transport)
  const input = { name: 'Rio', session: 'session', identity, model, cwd: dir }
  return { open, input, transport }
}
const answer = (content: string) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { completion_tokens: 2, prompt_tokens: 4 },
  })
const chunk = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }], usage: null }) + '\n\n'
const sse = (source: string, broken = false) => {
  let sent = false
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(new TextEncoder().encode(source))
        } else if (broken) controller.error(new Error('connection dropped'))
        else controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  )
}
const requestMessages = (transport: ReturnType<typeof vi.fn<typeof fetch>>, call = -1) => {
  const body = JSON.parse(String(transport.mock.calls.at(call)?.[1]?.body))
  return body.messages as { role: string; content?: string | null }[]
}
const stoppedNote = (messages: { role: string; content?: string | null }[]) =>
  messages.filter((message) => message.role === 'assistant').map((message) => String(message.content)).find((text) => text.startsWith('[Note from the host'))

test('an HTTP model error keeps the stopped turn in the next Being runtime request', async () => {
  const { open, input, transport } = setup()
  const rt = open()
  try {
    transport.mockResolvedValueOnce(new Response('', { status: 500 })).mockResolvedValueOnce(answer('after error'))
    const task = { name: 'Rio', session: 'session', id: 'one' }
    await rt.submit({ ...input, id: 'one', message: 'remember me after http error' })
    expect(rt.read(task, 0)?.reply).toMatchObject({ type: 'error' })
    await rt.submit({ ...input, id: 'two', message: 'continue after error' })
    const messages = requestMessages(transport)
    const note = stoppedNote(messages)
    expect(note).toBeDefined()
    expect(note).toMatch(/unavailable|failed|stopped/i)
    expect(messages.some((message) => message.role === 'user' && message.content === 'remember me after http error')).toBe(true)
    expect(messages.some((message) => message.role === 'user' && message.content === 'continue after error')).toBe(true)
  } finally {
    await rt.close()
  }
})

test('a model timeout keeps the stopped turn in the next Being runtime request', async () => {
  const { open, input, transport } = setup()
  const rt = open()
  try {
    let hanging = true
    transport.mockImplementation((_url, init) => {
      if (!hanging) return Promise.resolve(answer('after timeout'))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'TimeoutError')), { once: true })
      })
    })
    const task = { name: 'Rio', session: 'session', id: 'one' }
    await rt.submit({ ...input, id: 'one', message: 'remember me after timeout', model: { ...model, timeoutMs: 20 } })
    expect(rt.read(task, 0)?.reply).toMatchObject({ type: 'error' })
    hanging = false
    await rt.submit({ ...input, id: 'two', message: 'continue after timeout', model: { ...model, timeoutMs: 20 } })
    const messages = requestMessages(transport)
    const note = stoppedNote(messages)
    expect(note).toBeDefined()
    expect(note).toMatch(/timed out|timeout|failed|stopped/i)
    expect(messages.some((message) => message.role === 'user' && message.content === 'remember me after timeout')).toBe(true)
    expect(messages.some((message) => message.role === 'user' && message.content === 'continue after timeout')).toBe(true)
  } finally {
    await rt.close()
  }
})

test('a stream interruption keeps partial text in the next Being runtime request', async () => {
  const { open, input, transport } = setup()
  const rt = open()
  try {
    let failing = true
    transport.mockImplementation(() =>
      Promise.resolve(
        failing
          ? sse(chunk({ content: 'partial before drop' }), true)
          : answer('after drop'),
      ),
    )
    const task = { name: 'Rio', session: 'session', id: 'one' }
    await rt.submit({ ...input, id: 'one', message: 'stream then drop', model: { ...model, stream: true } })
    expect(rt.read(task, 0)?.reply).toMatchObject({ type: 'error' })
    failing = false
    await rt.submit({ ...input, id: 'two', message: 'continue after drop', model: { ...model, stream: true } })
    const messages = requestMessages(transport)
    const note = stoppedNote(messages)
    expect(note).toBeDefined()
    expect(note).toContain('partial before drop')
    expect(messages.some((message) => message.role === 'user' && message.content === 'stream then drop')).toBe(true)
    expect(messages.some((message) => message.role === 'user' && message.content === 'continue after drop')).toBe(true)
  } finally {
    await rt.close()
  }
})

test('a user abort keeps the stopped turn in the next Being runtime request', async () => {
  const { open, input, transport } = setup()
  const rt = open()
  try {
    let mode: 'hang' | 'answer' = 'hang'
    transport.mockImplementation((_url, init) => {
      if (mode === 'answer') return Promise.resolve(answer('after abort'))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')), { once: true })
      })
    })
    const task = { name: 'Rio', session: 'session', id: 'one' }
    const pending = rt.submit({ ...input, id: 'one', message: 'abort me please' })
    await vi.waitFor(() => expect(transport).toHaveBeenCalled())
    expect(rt.cancel(task)).toBe(true)
    await pending
    expect(rt.read(task, 0)?.reply).toMatchObject({ type: 'error', code: 'STOP' })
    mode = 'answer'
    await rt.submit({ ...input, id: 'two', message: 'continue after abort' })
    const messages = requestMessages(transport)
    const note = stoppedNote(messages)
    expect(note).toBeDefined()
    expect(note).toMatch(/cancelled|stopped/i)
    expect(messages.some((message) => message.role === 'user' && message.content === 'abort me please')).toBe(true)
    expect(messages.some((message) => message.role === 'user' && message.content === 'continue after abort')).toBe(true)
  } finally {
    await rt.close()
  }
})
