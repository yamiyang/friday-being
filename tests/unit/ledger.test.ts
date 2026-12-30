import { DatabaseSync } from 'node:sqlite'
import { initialize } from '../../packages/being/src/store.js'
import { test, expect } from 'vitest'
const create = () => {
  const db = new DatabaseSync(':memory:')
  const { key } = initialize(db, { tenant: 't', owner: 'o', id: 'alice' })
  return { db, key }
}
import { ledger } from '../../packages/being/src/ledger.js'
test('maintenance starts at zero and cannot borrow the interactive reserve', () => {
  const { db, key } = create()
  const account = ledger(db, key, { interactive: 8 })
  expect(account.reserve('job', 'maintenance', 1)).toBe(false)
  expect(account.reserve('job', 'interactive', 8)).toBe(true)
  expect(account.balance()).toEqual({ interactive: 0, maintenance: 0, pending: 'job' })
  expect(() => account.reserve('job', 'interactive', 8)).toThrow('DUPLICATE_EVENT')
  expect(() => account.reserve('other', 'interactive', 1)).toThrow('PENDING_RUN')
  account.settle('job', 3)
  expect(account.balance()).toEqual({ interactive: 5, maintenance: 0, pending: null })
  expect(() => account.settle('job', 3)).toThrow('INVALID_SETTLEMENT')
  expect(() => account.reserve('job', 'interactive', 1)).toThrow('DUPLICATE_EVENT')
  expect(account.reserve('other', 'interactive', 6)).toBe(false)
  db.close()
})
test('restart retains an unresolved charge and refuses excess or invalid settlement', () => {
  const { db, key } = create()
  const account = ledger(db, key, { maintenance: 12 })
  expect(account.reserve('task', 'maintenance', 12)).toEqual(true)
  const reopened = ledger(db, key, { maintenance: 1000 })
  expect(reopened.balance()).toEqual({ interactive: 0, maintenance: 0, pending: 'task' })
  for (const amount of [-1, 13, 1.5, NaN])
    expect(() => reopened.settle('task', amount)).toThrow('INVALID_SETTLEMENT')
  expect(() => reopened.settle('other', 0)).toThrow('INVALID_SETTLEMENT')
  reopened.settle('task', 0)
  expect(account.balance().maintenance).toBe(12)
  db.close()
})
test('invalid allowance, event, activity or reservation is rejected', () => {
  const { db, key } = create()
  expect(() => ledger(db, key, { maintenance: -1 })).toThrow('INVALID_BUDGET')
  expect(() => ledger(db, key, { interactive: NaN })).toThrow('INVALID_BUDGET')
  const account = ledger(db, key)
  expect(() => account.reserve('e', 'other' as never, 1)).toThrow('INVALID_BUDGET')
  expect(() => account.reserve('e', 'interactive', 0)).toThrow('INVALID_BUDGET')
  expect(() => account.reserve('', 'interactive', 1)).toThrow('INVALID_INPUT')
  db.close()
})
test('funding waits for settlement so its refund can never overflow the wallet', () => {
  const { db, key } = create()
  const account = ledger(db, key, { interactive: 10 })
  account.reserve('a', 'interactive', 2)
  expect(() => account.fund(2)).toThrow('PENDING_RUN')
  db.close()
})
