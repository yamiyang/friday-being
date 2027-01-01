import type { ChatInput, ModelProvider, ModelEvent, Reply } from '@kinyo/harness'
import { expect } from 'vitest'
type Step = (input: ChatInput, signal: AbortSignal) => Reply | Promise<Reply>
export function script(...steps: (string | Step)[]) {
  const inputs: ChatInput[] = []
  const expected = steps.length
  const errors: unknown[] = []
  const provider: ModelProvider = {
    async *generate(input, { signal }): AsyncGenerator<ModelEvent> {
      inputs.push(input)
      try {
        const step = steps.shift()
        if (step === undefined) throw Error('UNEXPECTED_REQUEST')
        const reply: Reply =
          typeof step === 'string' ? { kind: 'text', text: step } : await step(input, signal)
        yield { type: 'completed', reply, usage: 4 }
      } catch (e) {
        errors.push(e)
        throw e
      }
    },
  }
  return {
    provider,
    inputs,
    verify() {
      expect(errors).toEqual([])
      expect(inputs).toHaveLength(expected)
      expect(steps).toHaveLength(0)
    },
  }
}
export function directory(input: ChatInput) {
  return JSON.parse(JSON.parse(input.context!.split('\n')[1]!).content) as {
    label: string
    ref: string
    status: string
  }[]
}
export function read(input: ChatInput): Reply {
  return { kind: 'tool', action: { name: 'memory.read', args: { ref: directory(input)[0]!.ref } } }
}
