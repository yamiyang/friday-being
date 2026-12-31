import { expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import type { Task, TaskState } from 'fridai-sdk/a2a'
import { durableTasks } from '../../packages/being/src/tasks.js'

const make = (
  id: string,
  state: TaskState = 'TASK_STATE_COMPLETED',
  messageId = 'm-' + id,
): Task => ({
  id,
  contextId: 'c',
  status: { state, timestamp: '2026-01-01T00:00:00.000Z' },
  history: [
    { messageId, role: 'ROLE_USER', parts: [{ text: 'hi' }] },
    { messageId: 'reply-' + id, role: 'ROLE_AGENT', parts: [{ text: 'yo' }] },
  ],
})

test('tasks survive reopening and stay inside one Being and one contact', async () => {
  const db = new DatabaseSync(':memory:')
  const first = durableTasks(db, 'a', () => 1)
  await first.save('bob', make('t1'))
  await first.save('bob', { ...make('t1'), metadata: { n: 1 } })
  await first.save('bob', make('t2', 'TASK_STATE_COMPLETED', 'm-t1'))
  await first.save('eve', make('t1'))
  const again = durableTasks(db, 'a', () => 1)
  expect(await again.load('bob', 't1')).toEqual({ ...make('t1'), metadata: { n: 1 } })
  expect(await again.load('bob', 'none')).toBeUndefined()
  expect((await again.list('bob')).map((t) => t.id)).toEqual(['t1', 't2'])
  expect((await again.find('bob', 'm-t1')).map((t) => t.id)).toEqual(['t1', 't2'])
  expect(await again.find('bob', 'reply-t1')).toEqual([])
  expect(await again.find('eve', 'm-t2')).toEqual([])
  const other = durableTasks(db, 'b', () => 1)
  expect(await other.list('bob')).toEqual([])
  expect(await other.load('bob', 't1')).toBeUndefined()
})

test('a restart fails harmless work and keeps possible writes open', async () => {
  const db = new DatabaseSync(':memory:')
  const before = durableTasks(db, 'a', () => 1)
  for (const [id, state] of [
    ['queued', 'TASK_STATE_SUBMITTED'],
    ['talking', 'TASK_STATE_WORKING'],
    ['writing', 'TASK_STATE_WORKING'],
    ['waiting', 'TASK_STATE_INPUT_REQUIRED'],
    ['done', 'TASK_STATE_COMPLETED'],
  ] as const)
    await before.save('bob', make(id, state))
  before.touch('bob', 'writing')
  before.touch('bob', 'done')
  await before.save('bob', make('writing', 'TASK_STATE_WORKING'))
  await durableTasks(db, 'other', () => 1).save('bob', make('theirs', 'TASK_STATE_WORKING'))
  const after = durableTasks(db, 'a', () => Date.UTC(2026, 5, 1))
  const states = Object.fromEntries((await after.list('bob')).map((t) => [t.id, t.status.state]))
  expect(states).toEqual({
    queued: 'TASK_STATE_FAILED',
    talking: 'TASK_STATE_FAILED',
    writing: 'TASK_STATE_WORKING',
    waiting: 'TASK_STATE_INPUT_REQUIRED',
    done: 'TASK_STATE_COMPLETED',
  })
  const failed = await after.load('bob', 'queued')
  expect(failed!.status.timestamp).toBe('2026-06-01T00:00:00.000Z')
  expect(after.uncertain()).toEqual([
    { principal: 'bob', task: make('writing', 'TASK_STATE_WORKING') },
  ])
})

test('the number of recent tasks is counted for each contact', async () => {
  let now = 100
  const tasks = durableTasks(new DatabaseSync(':memory:'), 'a', () => now)
  await tasks.save('bob', make('t1'))
  now = 200
  await tasks.save('bob', make('t1'))
  await tasks.save('bob', make('t2'))
  await tasks.save('eve', make('t3'))
  expect(tasks.started('bob', 0)).toBe(2)
  expect(tasks.started('bob', 101)).toBe(1)
  expect(tasks.started('nobody', 0)).toBe(0)
})

test('recent finished tasks of one context come back in order', async () => {
  const tasks = durableTasks(new DatabaseSync(':memory:'), 'a', () => 1)
  for (const id of ['1', '2', '3']) await tasks.save('bob', make(id))
  await tasks.save('bob', { ...make('4'), contextId: 'other' })
  await tasks.save('bob', make('5', 'TASK_STATE_FAILED'))
  await tasks.save('eve', make('6'))
  expect(tasks.recent('bob', 'c', 2).map((t) => t.id)).toEqual(['2', '3'])
  expect(tasks.recent('bob', 'c', 9).map((t) => t.id)).toEqual(['1', '2', '3'])
})
