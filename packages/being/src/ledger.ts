import type { DatabaseSync } from 'node:sqlite'
import { atomic, text } from './store.js'
export type Activity = 'interactive' | 'maintenance'
// `null` means unlimited. Maintenance remains a finite allowance.
export type Allowance = {
  interactive?: number | null
  maintenance?: number
}
export interface Balance {
  interactive: number | null
  maintenance: number
  pending: string | null
}
export function ledger(
  db: DatabaseSync,
  key: string,
  { interactive = 0, maintenance = 0 }: Allowance = {},
) {
  if (!(interactive === null || (Number.isSafeInteger(interactive) && interactive >= 0)))
    throw Error('INVALID_BUDGET')
  if (!Number.isSafeInteger(maintenance) || maintenance < 0) throw Error('INVALID_BUDGET')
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
  function reserve(event: string, activity: Activity, amount: number, before?: () => void) {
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
      const available = wallet[activity]
      if (available !== null && available < amount) return false
      db.prepare('INSERT INTO runs VALUES(?,?,?,?,NULL)').run(key, event, activity, amount)
      update(activity, -amount, event)
      before?.()
      return true
    })
  }
  // Keep the entire debit and the unresolved receipt, but release the dispatch slot.
  function hold(event: string) {
    const result = db
      .prepare('UPDATE wallets SET pending=NULL WHERE space=? AND pending=?')
      .run(key, event)
    if (result.changes !== 1) throw Error('INVALID_SETTLEMENT')
  }
  function holds() {
    return db
      .prepare(
        `SELECT event,activity,reserved FROM runs WHERE space=? AND charged IS NULL
      AND event IS NOT (SELECT pending FROM wallets WHERE space=?) ORDER BY rowid`,
      )
      .all(key, key)
  }
  function settle(event: string, used: number, after?: () => void) {
    atomic(db, () => {
      const row = db
        .prepare('SELECT activity,reserved FROM runs WHERE space=? AND event=? AND charged IS NULL')
        .get(key, event)
      if (!row || !Number.isSafeInteger(used) || used < 0 || used > Number(row.reserved))
        throw Error('INVALID_SETTLEMENT')
      const { pending } = balance()
      if (pending && pending !== event) throw Error('PENDING_RUN')
      db.prepare('UPDATE runs SET charged=? WHERE space=? AND event=?').run(used, key, event)
      update(row.activity as Activity, Number(row.reserved) - used, null)
      after?.()
    })
  }
  function fund(amount: number) {
    return atomic(db, () => {
      const wallet = balance()
      if (wallet.pending) throw Error('PENDING_RUN')
      if (!Number.isSafeInteger(amount) || amount <= 0) throw Error('INVALID_BUDGET')
      if (wallet.interactive === null) return
      const refundable = db
        .prepare(
          "SELECT COALESCE(SUM(reserved),0) AS total FROM runs WHERE space=? AND activity='interactive' AND charged IS NULL",
        )
        .get(key)!
      if (!Number.isSafeInteger(wallet.interactive + amount + Number(refundable.total)))
        throw Error('INVALID_BUDGET')
      update('interactive', amount, null)
    })
  }
  // A prepaid charge deducts from the wallet at once and never occupies the pending slot of a turn.
  // Until it is settled its row keeps the PREPAID sentinel, so a crash leaves the full charge.
  const PREPAID = -1
  function claim(event: string, activity: Activity, amount: number): boolean {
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
      const available = wallet[activity]
      if (available !== null && available < amount) return false
      update(activity, -amount, wallet.pending)
      db.prepare('INSERT INTO runs VALUES(?,?,?,?,?)').run(key, event, activity, amount, PREPAID)
      return true
    })
  }
  function refund(event: string, used: number) {
    text(event)
    atomic(db, () => {
      const row = db
        .prepare('SELECT activity,reserved FROM runs WHERE space=? AND event=? AND charged=?')
        .get(key, event, PREPAID) as { activity: string; reserved: number } | undefined
      if (!row || !Number.isSafeInteger(used) || used < 0 || used > Number(row.reserved))
        throw Error('INVALID_SETTLEMENT')
      db.prepare('UPDATE runs SET charged=? WHERE space=? AND event=?').run(used, key, event)
      update(row.activity as Activity, Number(row.reserved) - used, balance().pending)
    })
  }
  return { balance, reserve, settle, fund, hold, holds, claim, refund }
}
