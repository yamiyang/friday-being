import type { DatabaseSync } from 'node:sqlite'
import { atomic, text } from './store.js'
export type Activity = 'interactive' | 'maintenance'
export type Allowance = Partial<Record<Activity, number>>
export interface Balance {
  interactive: number
  maintenance: number
  pending: string | null
}
export function ledger(
  db: DatabaseSync,
  key: string,
  { interactive = 0, maintenance = 0 }: Allowance = {},
) {
  if (![interactive, maintenance].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw Error('INVALID_BUDGET')
  db.prepare('INSERT OR IGNORE INTO wallets VALUES(?,?,?,NULL)').run(key, interactive, maintenance)
  function balance() {
    const row = db
      .prepare('SELECT interactive,maintenance,pending FROM wallets WHERE space=?')
      .get(key)!
    return { ...row } as unknown as Balance
  }
  function update(activity: Activity, delta: number, pending: string | null) {
    db.prepare(
      'UPDATE wallets SET interactive=interactive+?, maintenance=maintenance+?, pending=? WHERE space=?',
    ).run(
      activity === 'interactive' ? delta : 0,
      activity === 'maintenance' ? delta : 0,
      pending,
      key,
    )
  }
  function reserve(event: string, activity: Activity, amount: number) {
    text(event)
    if (
      (activity !== 'interactive' && activity !== 'maintenance') ||
      !Number.isSafeInteger(amount) ||
      amount <= 0
    )
      throw Error('INVALID_BUDGET')
    return atomic(db, () => {
      if (db.prepare('SELECT 1 FROM runs WHERE space=? AND event=?').get(key, event))
        throw Error('DUPLICATE_EVENT')
      const wallet = balance()
      if (wallet.pending) throw Error('PENDING_RUN')
      if (wallet[activity] < amount) return false
      db.prepare('INSERT INTO runs VALUES(?,?,?,?,NULL)').run(key, event, activity, amount)
      update(activity, -amount, event)
      return true
    })
  }
  function settle(event: string, used: number) {
    atomic(db, () => {
      const row = db
        .prepare('SELECT activity,reserved FROM runs WHERE space=? AND event=? AND charged IS NULL')
        .get(key, event)
      if (!row || !Number.isSafeInteger(used) || used < 0 || used > Number(row.reserved))
        throw Error('INVALID_SETTLEMENT')
      db.prepare('UPDATE runs SET charged=? WHERE space=? AND event=?').run(used, key, event)
      update(row.activity as Activity, Number(row.reserved) - used, null)
    })
  }
  function fund(amount: number) {
    return atomic(db, () => {
      const wallet = balance()
      if (wallet.pending) throw Error('PENDING_RUN')
      if (
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        !Number.isSafeInteger(wallet.interactive + amount)
      )
        throw Error('INVALID_BUDGET')
      update('interactive', amount, null)
    })
  }
  return { balance, reserve, settle, fund }
}
