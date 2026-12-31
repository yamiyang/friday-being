import type { DatabaseSync } from 'node:sqlite'
import { atomic, digest, text } from './store.js'

const strategies = ['direct', 'verify', 'explore'] as const
export type Strategy = (typeof strategies)[number]
export type Rating = 'good' | 'bad' | 'clear'
type Result = 'delivered' | 'interrupted' | 'stopped'
type Effort = 'low' | 'medium' | 'high'
type Affect = {
  valence: number
  arousal: number
  control: number
  relief: number
  disappointment: number
}
type Decision = (
  | { version: 1 }
  | { version: 2; focused: boolean }
  | { version: 3; affect: Affect; reasoningEffort: Effort }
) & {
  strategy: Strategy
  expected: number
  alternatives: { strategy: Strategy; score: number }[]
}
type Experience = {
  domain: string
  strategy: Strategy
  finished: number
  outcome: Result
  source: string | null
  cost: number | null
  rested: number
  rating: number
  confidence: number
  rated: number
  social: number
  knowledge: number
  surprise: number
}
export interface Controls {
  affect?: boolean
  learning?: boolean
}
const values = () => ({ direct: 0, verify: 0, explore: 0 })
const bound = (x: number) => Math.min(1, Math.max(-1, x))
const minute = 60000
export function project(
  rows: Experience[],
  domain: string,
  at: number,
  pressure: number,
  conflicts: number,
  controls: Controls,
  life: { morning: number; disappointment: number },
) {
  const preferences = values()
  const tendencies = values()
  const support = values()
  const contexts = new Map(strategies.map((s) => [s, new Set<string>()]))
  let valence = 0,
    mood = 0,
    fatigue = 0,
    relief = 0,
    interest = 0
  const exposure = new Map<string, { strength: number; at: number }>()
  let previous: Experience | undefined
  let reliability = 0.9
  let arousal = 0,
    control = 0.5
  const seen = new Set<string>()
  let signals: {
    reward: number
    adaptation: number
    progress: number
    information: number
    social: number
    cost: number | null
    surprise: number
  } = {
    reward: 0,
    adaptation: 0,
    progress: 0,
    information: 0,
    social: 0,
    cost: 0,
    surprise: 0,
  }
  const decay = (then: number, halfLife: number) =>
    2 ** (-Math.max(0, at - then) / (minute * halfLife))
  for (const row of rows) {
    const { strategy, finished, rating, confidence } = row
    const progress = Number(row.outcome === 'delivered')
    const interrupted = Number(row.outcome === 'interrupted')
    const recovery =
      previous?.outcome === 'interrupted' ? progress * decay(previous.finished, 30) : 0
    const error = progress - reliability * (interrupted + progress)
    reliability += 0.25 * error * decay(finished, 120)
    const social = row.social * confidence
    const information = Number(row.source !== null && !seen.has(row.source))
    if (row.source !== null) seen.add(row.source)
    // Adapt to recent rewards for this strategy in this domain. Keep the outcome for learning.
    const stimulus = row.domain + ':' + strategy
    const prior = exposure.get(stimulus)
    const strength = prior
      ? prior.strength * 2 ** (-Math.max(0, finished - prior.at) / (12 * 60 * minute))
      : 0
    const adaptation = (0.75 * strength) / (strength + 3)
    const gain = 1 - adaptation
    const pulse = 0.14 * progress - 0.7 * interrupted + 0.86 * recovery
    const impact = pulse > 0 ? gain * pulse : pulse
    const socialImpact = social > 0 ? gain * social : social
    const reward = impact + 0.55 * socialImpact
    if (reward > 0) exposure.set(stimulus, { at: finished, strength: strength + 1 })
    signals = {
      reward,
      adaptation,
      progress,
      information,
      social,
      cost: row.cost,
      surprise: Math.max(Math.abs(error), row.surprise * confidence),
    }
    // Activation follows prediction error and salient feedback. Control follows
    // reliable outcomes and task appraisal. Both return to baseline with time.
    const feedback = confidence * decay(row.rated, 12)
    arousal = bound(
      0.45 * arousal +
        Math.abs(error) * decay(finished, 12) +
        Math.max(Math.abs(row.social), row.surprise) * feedback,
    )
    control = Math.max(0, bound(0.5 + (reliability - 0.9) + 0.4 * rating * feedback))
    relief = recovery * decay(finished, 8)
    // Recent events should still matter after a long streak of routine successes.
    valence = bound(
      0.48 * valence + impact * decay(finished, 8) + socialImpact * 0.55 * decay(row.rated, 8),
    )
    // Slow mood tracks outcomes even when repetition blunts the immediate pleasure.
    mood = bound(
      0.93 * mood + 0.18 * (pulse * decay(finished, 180) + social * decay(row.rated, 180)),
    )
    fatigue += (1 - row.rested) * 0.09 * decay(finished, 25)
    interest += (information + row.knowledge * confidence) * decay(finished, 60)
    previous = row
    if (!rating || controls.learning === false) continue
    if (row.domain === domain)
      preferences[strategy] += 0.4 * confidence * (rating - preferences[strategy])
    if (row.rested) {
      contexts.get(strategy)!.add(row.domain)
      support[strategy] += confidence
      tendencies[strategy] += rating * confidence
    }
  }
  for (const s of strategies) {
    const weight = support[s]
    tendencies[s] =
      weight >= 3 && contexts.get(s)!.size >= 2 && Math.abs(tendencies[s]) >= 0.75 * weight
        ? (0.1 * tendencies[s]) / weight
        : 0
  }
  fatigue = bound(fatigue + Math.min(0.35, conflicts * 0.04))
  valence = bound(valence + life.morning / 50 - 0.4 * life.disappointment)
  const dimensions: Affect = {
    valence,
    arousal,
    control,
    relief,
    disappointment: life.disappointment,
  }
  const emotion = impression(dimensions)
  const affect = controls.affect === false ? 0 : bound(valence + 0.4 * mood)
  const drives = {
    curiosity: bound(interest * 0.25),
    conservation: pressure,
    rest: fatigue,
    achievement: 1 - signals.progress,
    affiliation: 0.5 - 0.5 * signals.social,
  }
  const priors = {
    direct: 0.15 + 0.15 * pressure,
    verify: 0.04 + 0.25 * Math.max(0, 0.9 - reliability) + Math.max(0, -affect) * 0.55,
    explore: 0.02 + drives.curiosity * 0.25 + Math.max(0, affect) * 0.08,
  }
  const alternatives = strategies
    .map((strategy) => ({
      strategy,
      score: priors[strategy] + preferences[strategy] + tendencies[strategy],
    }))
    .sort((a, b) => b.score - a.score)
  const strategy = alternatives[0]!.strategy
  return {
    affect: dimensions,
    reasoningEffort: effort(dimensions, strategy),
    pleasure: 50 + 50 * valence,
    emotion,
    lastTurn: previous?.outcome ?? 'none',
    reliability,
    valence,
    mood,
    fatigue,
    pressure,
    drives,
    signals,
    preferences,
    tendencies,
    strategy,
    alternatives,
  }
}

export type Psyche = ReturnType<typeof project>

// Only this fixed vocabulary can cross the actor's self-observation boundary.
const impressions = {
  excitement: 'Excited.',
  calm: 'Calm and steady.',
  satisfaction: 'Content.',
  frustration: 'Uneasy.',
  disappointment: 'A little down.',
  relief: 'Relieved.',
}
export function impression({
  valence,
  arousal,
  control,
  disappointment,
  relief,
}: Affect): keyof typeof impressions {
  if (disappointment > 0.15 && valence < 0) return 'disappointment'
  if (Math.abs(valence) < 0.06) return 'calm'
  if (valence < 0) return 'frustration'
  if (relief > 0.3) return 'relief'
  if (arousal >= 0.55 && control >= 0.6) return 'excitement'
  return 'satisfaction'
}

function effort({ control, valence, arousal }: Affect, strategy: Strategy): Effort {
  if (strategy === 'verify' || control < 0.4 || valence < -0.2) return 'high'
  if (strategy === 'direct' && control >= 0.7 && valence > 0.2 && arousal >= 0.4) return 'low'
  return 'medium'
}

export function selfObservation(read: () => Psyche) {
  return {
    name: 'introspect',
    fields: [],
    write: false,
    approval: false,
    description:
      'Check how you feel right now before describing your feelings. Report only the impression. Do not infer causes, blame anyone or ask for reassurance.',
    execute: () => introspect(read()),
  }
}

function introspect(state: Psyche) {
  return impressions[state.emotion]
}

export function psychology(
  db: DatabaseSync,
  key: string,
  now: () => number,
  capacity: number,
  inspect: (at: number) => { morning: number; disappointment: number },
) {
  // Additive side tables also work with existing v1 memory stores.
  db.exec(`CREATE TABLE IF NOT EXISTS psyche_v1 (
    seq INTEGER PRIMARY KEY, space TEXT, event TEXT, domain TEXT, strategy TEXT, plan TEXT,
    finished INTEGER, outcome TEXT, observed INTEGER DEFAULT 0, rested INTEGER DEFAULT 0,
    UNIQUE(space,event)) STRICT;
    CREATE INDEX IF NOT EXISTS psyche_note_revision ON notes(space,revision);
    CREATE INDEX IF NOT EXISTS psyche_timeline ON psyche_v1(space,seq);
    CREATE TABLE IF NOT EXISTS feedback_v1 (
    space TEXT,event TEXT,revision INTEGER,rating INTEGER,confidence REAL,at INTEGER,
    PRIMARY KEY(space,event,revision)) STRICT;`)
  const domainKey = (domain: string) => digest(key, text(domain))
  function psyche(domain = 'general', controls: Controls = {}) {
    const wallet = db
      .prepare(
        `SELECT interactive,(SELECT count(*) FROM notes WHERE space=? AND status='uncertain') AS conflicts FROM wallets WHERE space=?`,
      )
      .get(key, key)!
    const rows = db
      .prepare(
        `SELECT p.domain,p.strategy,p.finished,p.outcome,n.source,p.rested,
      CAST(r.charged AS REAL)/r.reserved AS cost,COALESCE(f.rating,c.progress,0) AS rating,
      COALESCE(f.rating,c.social,0) AS social,COALESCE(c.knowledge,0) AS knowledge,COALESCE(c.surprise,0) AS surprise,
      COALESCE(f.confidence,c.confidence*0.5,0) AS confidence,COALESCE(f.at,c.at,0) AS rated
      FROM psyche_v1 p JOIN runs r USING(space,event)
      LEFT JOIN notes n ON n.space=p.space AND n.revision=p.observed
      LEFT JOIN feedback_v1 f ON f.space=p.space AND f.event=p.event AND
      f.revision=(SELECT max(revision) FROM feedback_v1 WHERE space=p.space AND event=p.event)
      LEFT JOIN critic_v1 c ON f.revision IS NULL AND c.space=p.space AND c.event=p.event AND c.status='accepted'
      WHERE p.space=? AND p.finished IS NOT NULL ORDER BY p.seq`,
      )
      .all(key) as unknown as Experience[]
    const at = now()
    return project(
      rows,
      domainKey(domain),
      at,
      wallet.interactive === null
        ? 0
        : Math.max(0, 1 - Number(wallet.interactive) / (4 * capacity)),
      Number(wallet.conflicts),
      controls,
      inspect(at),
    )
  }
  function begin(event: string, domain: string, state: Psyche) {
    const { strategy, alternatives, preferences } = state
    const plan: Decision = {
      version: 3,
      affect: state.affect,
      reasoningEffort: state.reasoningEffort,
      strategy,
      alternatives,
      expected: preferences[strategy],
    }
    db.prepare('INSERT INTO psyche_v1(space,event,domain,strategy,plan) VALUES(?,?,?,?,?)').run(
      key,
      event,
      domainKey(domain),
      strategy,
      JSON.stringify(plan),
    )
  }
  function finish(event: string, outcome: Result, observed: number, finished: number) {
    db.prepare(
      'UPDATE psyche_v1 SET outcome=?,finished=?,observed=? WHERE space=? AND event=?',
    ).run(outcome, finished, observed, key, event)
  }
  function decision(event: string): Decision | undefined {
    const row = db.prepare('SELECT plan FROM psyche_v1 WHERE space=? AND event=?').get(key, event)
    return row && JSON.parse(String(row.plan))
  }
  function feedback(event: string, expected: number, rating: Rating, confidence = 1) {
    if (
      !['good', 'bad', 'clear'].includes(rating) ||
      !Number.isSafeInteger(expected) ||
      expected < 0 ||
      !Number.isFinite(confidence) ||
      confidence <= 0 ||
      confidence > 1
    )
      throw Error('INVALID_FEEDBACK')
    const at = now()
    const value = { good: 1, bad: -1, clear: 0 }[rating]
    return atomic(db, () => {
      const target = db
        .prepare("SELECT 1 FROM psyche_v1 WHERE space=? AND event=? AND outcome='delivered'")
        .get(key, event)
      if (!target) throw Error('NO_DELIVERY')
      const revision = expected + 1
      const receipt = db
        .prepare(
          'SELECT rating,confidence FROM feedback_v1 WHERE space=? AND event=? AND revision=?',
        )
        .get(key, event, revision)
      if (receipt) {
        if (receipt.rating !== value || receipt.confidence !== confidence)
          throw Error('STALE_REVISION')
        return revision
      }
      const last = db
        .prepare(
          'SELECT COALESCE(MAX(revision),0) AS rev FROM feedback_v1 WHERE space=? AND event=?',
        )
        .get(key, event)!
      if (last.rev !== expected) throw Error('STALE_REVISION')
      db.prepare('INSERT INTO feedback_v1 VALUES(?,?,?,?,?,?)').run(
        key,
        event,
        revision,
        value,
        confidence,
        at,
      )
      db.prepare('UPDATE psyche_v1 SET rested=0 WHERE space=? AND event=?').run(key, event)
      return revision
    })
  }
  function sleep() {
    db.prepare(
      'UPDATE psyche_v1 SET rested=1 WHERE space=? AND finished IS NOT NULL AND rested=0',
    ).run(key)
  }
  return { psyche, begin, finish, decision, feedback, sleep }
}
