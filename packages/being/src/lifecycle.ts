import type { DatabaseSync } from 'node:sqlite'
import { atomic, digest } from './store.js'

const hour = 3600000
const day = 24 * hour
const rest = 2 * hour
const maxGap = 90 * 60000
export interface TickOptions {
  available?: boolean
  allowCheckIn?: boolean
}

export function lifecycle(
  db: DatabaseSync,
  key: string,
  now: () => number,
  timeZone: string | undefined,
) {
  const clock = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  })
  function local(at: number) {
    const { year, month, day, hour } = Object.fromEntries(
      clock.formatToParts(at).map((part) => [part.type, part.value]),
    )
    return { date: year + '-' + month + '-' + day, hour: Number(hour) }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS life_v1(
    seq INTEGER PRIMARY KEY,space TEXT, kind TEXT, id TEXT, at INTEGER, UNIQUE(space,kind,id)) STRICT;
    CREATE TABLE IF NOT EXISTS watch_v1(space TEXT PRIMARY KEY,since INTEGER,seen INTEGER) STRICT;
    CREATE INDEX IF NOT EXISTS life_clock ON life_v1(space,kind,at);`)
  function contact(event: string, at: number) {
    // The caller commits this timestamp with the model reservation.
    db.prepare("INSERT INTO life_v1(space,kind,id,at) VALUES(?,'contact',?,?)").run(
      key,
      digest(event),
      at,
    )
  }
  function inspect(at: number) {
    const current = local(at)
    const history = db
      .prepare(
        "SELECT at FROM life_v1 WHERE space=? AND kind='contact' AND at BETWEEN ? AND ? ORDER BY at",
      )
      .all(key, at - 30 * day, at)
    const samples = new Map<string, number>()
    const days = new Set<string>()
    for (const row of history) {
      const time = Number(row.at)
      const point = local(time)
      days.add(point.date)
      samples.set(point.date + ':' + point.hour, point.hour)
    }
    // Prefer 03:00 until there is a routine. Score both hours of a possible rest.
    let sleepHour = 3
    if (days.size >= 5) {
      const load = Array<number>(24).fill(0)
      for (const h of samples.values()) load[h] = load[h]! + 1
      const score = (h: number) => load[h]! + load[h + 1]! + Math.abs(3 - h) * 0.05
      for (let h = 0; h <= 6; h++) if (score(h) < score(sleepHour)) sleepHour = h
    }
    const events = db
      .prepare(
        `SELECT COUNT(*) AS contacts,MAX(seq) AS seq,MAX(at) AS last FROM life_v1 WHERE space=? AND kind='contact'`,
      )
      .get(key)!
    const watch = db.prepare('SELECT since,seen FROM watch_v1 WHERE space=?').get(key)
    const lastContact = events.last as number | null
    // Silence is evidence only while the host continuously attests reachability.
    const observed =
      watch && at - Number(watch.seen) <= maxGap && lastContact !== null
        ? Math.max(0, (Number(watch.seen) - Math.max(lastContact, Number(watch.since))) / day)
        : 0
    const expectation =
      days.size < 5
        ? 0
        : Math.min(1, days.size / (1 + (lastContact! - Number(history[0]!.at)) / day))
    const disappointment =
      expectation * Math.min(1, Math.max(0, observed - 1) / 4) * 2 ** (-observed / 14)
    const sleeps = db
      .prepare(
        "SELECT COUNT(*) AS rests,MAX(seq) AS seq,MAX(at) AS last FROM life_v1 WHERE space=? AND kind='sleep'",
      )
      .get(key)!
    const sleeping =
      sleeps.last !== null &&
      Number(sleeps.seq) > Number(events.seq) &&
      at < Number(sleeps.last) + rest
    const phase = events.last === null ? 'dormant' : sleeping ? 'sleeping' : 'awake'
    const recovery = db
      .prepare(
        `SELECT MAX(s.at) AS latest FROM life_v1 s WHERE s.space=? AND s.kind='sleep' AND s.at+?<=?
      AND NOT EXISTS(SELECT 1 FROM life_v1 c WHERE c.space=s.space AND c.kind='contact' AND c.seq>s.seq AND c.at<s.at+?)`,
      )
      .get(key, rest, at, rest)!
    const morning =
      recovery.latest === null ? 0 : 8 * 2 ** (-(at - Number(recovery.latest) - rest) / (3 * hour))
    return {
      phase,
      sleepHour,
      contacts: Number(events.contacts),
      rests: Number(sleeps.rests),
      morning,
      lastContact,
      expectation,
      disappointment,
      localHour: current.hour,
      timeZone: clock.resolvedOptions().timeZone,
    }
  }
  function beginRest(at: number) {
    return db
      .prepare(
        `INSERT OR IGNORE INTO life_v1(space,kind,id,at)
      SELECT ?,'sleep',?,? WHERE NOT EXISTS
      (SELECT 1 FROM life_v1 WHERE space=? AND kind='sleep' AND at>?)`,
      )
      .run(key, local(at).date, at, key, at - 20 * hour).changes
  }
  function busy() {
    return db.prepare('SELECT pending FROM wallets WHERE space=?').get(key)!.pending
  }
  function sleep(consolidate: () => void) {
    const at = now()
    atomic(db, () => {
      if (busy()) throw Error('PENDING_RUN')
      if (inspect(at).phase === 'awake') beginRest(at)
      // Explicit consolidation is safe to repeat. A second rest credit is not.
      consolidate()
    })
  }
  function tick(
    consolidate: () => void,
    { available = false, allowCheckIn = false }: TickOptions = {},
  ): ReturnType<typeof inspect> & { notice?: 'check-in' } {
    const at = now()
    return atomic(db, () => {
      if (available === true) {
        db.prepare(
          `INSERT INTO watch_v1 VALUES(?,?,?) ON CONFLICT(space) DO UPDATE SET
          since=CASE WHEN excluded.seen-seen BETWEEN 0 AND ? THEN since ELSE excluded.seen END,seen=excluded.seen`,
        ).run(key, at, at, maxGap)
      } else db.prepare('DELETE FROM watch_v1 WHERE space=?').run(key)
      const state = inspect(at)
      if (state.phase !== 'awake' || busy()) return state
      if (state.localHour === state.sleepHour && at - state.lastContact! >= hour / 2) {
        if (beginRest(at)) consolidate()
        return inspect(at)
      }
      if (
        allowCheckIn === true &&
        state.disappointment >= 0.35 &&
        state.localHour >= 9 &&
        state.localHour < 20
      ) {
        // Claim once per absence, with a separate seven-day rate limit.
        const claim = db
          .prepare(
            `INSERT OR IGNORE INTO life_v1(space,kind,id,at)
          SELECT ?,'check-in',?,? WHERE NOT EXISTS
          (SELECT 1 FROM life_v1 WHERE space=? AND kind='check-in' AND at>?)`,
          )
          .run(key, String(state.lastContact), at, key, at - 7 * day)
        if (claim.changes) return { ...state, notice: 'check-in' as const }
      }
      return state
    })
  }
  function stop() {
    db.prepare(
      `INSERT INTO life_v1(space,kind,id,at) VALUES(?,'stop','runner',1)
     ON CONFLICT(space,kind,id) DO UPDATE SET at=at+1`,
    ).run(key)
  }
  function generation() {
    return db.prepare("SELECT at FROM life_v1 WHERE space=? AND kind='stop'").get(key)?.at
  }
  async function run(
    consolidate: () => void,
    options: TickOptions,
    notify: (notice: 'check-in') => void,
  ) {
    const started = generation()
    do {
      const state = tick(consolidate, options)
      if (state.notice) notify(state.notice)
      await new Promise<void>((resolve) => setTimeout(resolve, 60000))
    } while (started === generation())
  }
  return { contact, inspect, life: () => inspect(now()), tick, run, stop, sleep }
}
