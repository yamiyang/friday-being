import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, lstatSync, fchmodSync, openSync, closeSync, constants } from 'node:fs'
import { join } from 'node:path'
import type { CompatibleOptions, ModelProvider } from '@kinyo/harness'
import { chatGPTPlan } from './chatgpt.js'
import { atomic, text } from './store.js'

type Transport = CompatibleOptions['transport']

/** Result of verifying an authorization callback for one provider plugin. */
export interface PlanGrant {
  /** Provider-owned credential stored as JSON. */
  credential: unknown
  /** Stable identity of the authorized account at the provider. */
  subject: string
  /** Label shown in lists, such as an email address. */
  label: string
}

export interface PlanAuthorization {
  readonly url: string
  readonly state: string
  exchange(query: URLSearchParams): Promise<PlanGrant>
}

/**
 * A model account provider plugin. Core storage, the CLI and Chat only use this interface,
 * so a new provider is a new module registered in `builtinPlans`.
 */
export interface PlanProvider {
  readonly id: string
  readonly label: string
  readonly title: string
  readonly description: string
  /** Origin the browser may open for authorization. */
  readonly origin: string
  /** Request limits per account: per UTC day and per Being turn. */
  readonly limits: { readonly day: number; readonly turn: number }
  begin(input: {
    host: string
    redirect: string
    existing?: unknown
    transport?: Transport
  }): PlanAuthorization
  expires(credential: unknown): number
  token(credential: unknown): string
  refresh(credential: unknown, transport?: Transport): Promise<unknown>
  models(token: string, transport?: Transport): Promise<string[]>
  provider(input: {
    model: string
    accessToken(signal: AbortSignal): Promise<string>
    transport?: Transport
  }): ModelProvider
}

export interface PlanAccount {
  provider: string
  id: string
  label: string
}

export interface PlanSelection {
  provider: string
  account: string
  model: string
}

export type PlanProviderInfo = Pick<PlanProvider, 'id' | 'label' | 'title' | 'description' | 'origin'>

const dayMs = 86400000

/** First-party account provider plugins bundled with Being. */
export function builtinPlans(now: () => number): readonly PlanProvider[] {
  return [chatGPTPlan(now)]
}

/** Durable accounts, per-Being selections and request budgets for every registered provider. */
export function planAccounts(
  db: DatabaseSync,
  now: () => number,
  providers: readonly PlanProvider[] = builtinPlans(now),
  transport?: Transport,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plan_host_v1(id TEXT PRIMARY KEY CHECK(id='local'), host TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS plan_accounts_v1(
      provider TEXT NOT NULL, id TEXT NOT NULL, subject TEXT NOT NULL, label TEXT NOT NULL,
      credential TEXT NOT NULL, lease INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(provider, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS plan_selection_v1(
      name TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL,
      FOREIGN KEY(provider, account) REFERENCES plan_accounts_v1(provider, id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS plan_usage_v1(
      provider TEXT NOT NULL, account TEXT NOT NULL, day INTEGER NOT NULL, used INTEGER NOT NULL,
      PRIMARY KEY(provider, account, day)
    ) STRICT;
  `)
  function plugin(id: string) {
    const found = providers.find((item) => item.id === id)
    if (!found) throw Error('PLAN_PROVIDER_REQUIRED')
    return found
  }
  function account(provider: string, id: string) {
    const row = db
      .prepare('SELECT subject,label,credential,lease FROM plan_accounts_v1 WHERE provider=? AND id=?')
      .get(provider, id)
    if (!row) throw Error('PLAN_ACCOUNT_REQUIRED')
    return {
      subject: String(row.subject),
      lease: Number(row.lease),
      credential: String(row.credential),
      value: JSON.parse(String(row.credential)) as unknown,
    }
  }
  function selected(name: string) {
    return db
      .prepare('SELECT provider,account,model FROM plan_selection_v1 WHERE name=?')
      .get(name) as PlanSelection | undefined
  }
  function hostId() {
    const candidate = 'urn:uuid:' + randomUUID()
    db.prepare("INSERT OR IGNORE INTO plan_host_v1 VALUES('local',?)").run(candidate)
    return String(db.prepare("SELECT host FROM plan_host_v1 WHERE id='local'").get()!.host)
  }
  async function access(provider: string, id: string) {
    const found = plugin(provider)
    const previous = account(provider, id)
    const time = now()
    if (found.expires(previous.value) > time + 60000) return found.token(previous.value)
    const lease = time + 45000
    if (
      previous.lease > time ||
      !db
        .prepare(
          'UPDATE plan_accounts_v1 SET lease=? WHERE provider=? AND id=? AND lease=? AND credential=?',
        )
        .run(lease, provider, id, previous.lease, previous.credential).changes
    )
      throw Error('PLAN_REFRESH_BUSY')
    try {
      const refreshed = await found.refresh(previous.value, transport)
      if (
        !db
          .prepare(
            'UPDATE plan_accounts_v1 SET credential=?,lease=0 WHERE provider=? AND id=? AND lease=? AND credential=?',
          )
          .run(JSON.stringify(refreshed), provider, id, lease, previous.credential).changes
      )
        throw Error('PLAN_ACCOUNT_REQUIRED')
      return found.token(refreshed)
    } finally {
      db.prepare('UPDATE plan_accounts_v1 SET lease=0 WHERE provider=? AND id=? AND lease=?').run(
        provider,
        id,
        lease,
      )
    }
  }
  let cancel: (() => void) | undefined
  async function signIn(provider: string, existing?: string) {
    const found = plugin(provider)
    if (cancel) throw Error('PLAN_LOGIN_PENDING')
    const saved = existing ? account(provider, existing) : undefined
    let exchange: (query: URLSearchParams) => Promise<void>
    let finish: (result: string | null) => void
    const completed = new Promise<string | null>((resolve) => {
      finish = resolve
    })
    let attempted = false
    let expectedState: string
    let closed = false
    const server = createServer(async (req, res) => {
      const target = URL.parse(req.url!, 'http://127.0.0.1')
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      if (
        req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
        req.method !== 'GET' ||
        target?.pathname !== '/auth/callback' ||
        attempted
      ) {
        res.writeHead(404).end('Not found.')
        return
      }
      if (target.searchParams.get('state') !== expectedState) {
        res.writeHead(400).end('Invalid authorization state.')
        return
      }
      attempted = true
      try {
        await exchange(target.searchParams)
        res.end('The account is connected to Friday. Return to Friday to select it.')
      } catch {
        res.writeHead(400).end('Authorization failed. Start again from Friday.')
        finish(null)
      } finally {
        stop()
      }
    })
    const timer = setTimeout(() => stop(), 120000)
    timer.unref()
    function stop() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      server.close()
      finish(null)
      cancel = undefined
    }
    cancel = stop
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          const address = server.address() as { port: number }
          resolve(address.port)
        })
      })
      const pending = found.begin({
        host: hostId(),
        redirect: `http://127.0.0.1:${port}/auth/callback`,
        existing: saved?.value,
        transport,
      })
      expectedState = pending.state
      exchange = async (query) => {
        const grant = await pending.exchange(query)
        if (saved && saved.subject !== grant.subject) throw Error('PLAN_IDENTITY')
        if (closed) throw Error('PLAN_LOGIN_CANCELLED')
        const id = existing ?? randomUUID()
        db.prepare(
          `INSERT INTO plan_accounts_v1(provider,id,subject,label,credential) VALUES(?,?,?,?,?)
          ON CONFLICT(provider,id) DO UPDATE SET
            subject=excluded.subject,label=excluded.label,credential=excluded.credential,lease=0`,
        ).run(
          provider,
          id,
          text(grant.subject, 256),
          text(grant.label, 256),
          JSON.stringify(grant.credential),
        )
        finish(id)
      }
      return { url: pending.url, completed }
    } catch (error) {
      stop()
      throw error
    }
  }
  function reserve(found: PlanProvider, id: string) {
    const day = Math.floor(now() / dayMs)
    return atomic(db, () => {
      const row = db
        .prepare('SELECT used FROM plan_usage_v1 WHERE provider=? AND account=? AND day=?')
        .get(found.id, id, day)
      if (Number(row?.used ?? 0) >= found.limits.day) return false
      db.prepare(
        `INSERT INTO plan_usage_v1(provider,account,day,used) VALUES(?,?,?,1)
        ON CONFLICT(provider,account,day) DO UPDATE SET used=used+1`,
      ).run(found.id, id, day)
      return true
    })
  }
  return {
    providers(): PlanProviderInfo[] {
      return providers.map(({ id, label, title, description, origin }) => ({
        id,
        label,
        title,
        description,
        origin,
      }))
    },
    list(): PlanAccount[] {
      return db
        .prepare('SELECT provider,id,label FROM plan_accounts_v1 ORDER BY rowid')
        .all()
        .map(({ provider, id, label }) => ({
          provider: String(provider),
          id: String(id),
          label: String(label),
        }))
    },
    signIn,
    close: () => cancel?.(),
    async models(provider: string, id: string) {
      return plugin(provider).models(await access(provider, id), transport)
    },
    selected,
    select(name: string, provider: string, id: string | null, model: string) {
      text(name)
      if (id === null) {
        db.prepare('DELETE FROM plan_selection_v1 WHERE name=?').run(name)
        return
      }
      const found = plugin(provider)
      account(found.id, id)
      text(model)
      db.prepare(
        `INSERT INTO plan_selection_v1(name,provider,account,model) VALUES(?,?,?,?)
        ON CONFLICT(name) DO UPDATE SET provider=excluded.provider,account=excluded.account,model=excluded.model`,
      ).run(name, found.id, id, model)
    },
    disconnect(provider: string, id: string) {
      atomic(db, () => {
        db.prepare('DELETE FROM plan_selection_v1 WHERE provider=? AND account=?').run(provider, id)
        db.prepare('DELETE FROM plan_accounts_v1 WHERE provider=? AND id=?').run(provider, id)
      })
    },
    provider(name: string, port?: Transport): ModelProvider | undefined {
      const binding = selected(name)
      if (!binding) return
      const found = plugin(binding.provider)
      const upstream = found.provider({
        model: binding.model,
        accessToken: () => access(found.id, binding.account),
        transport: port ?? transport,
      })
      let calls = 0
      return {
        async *generate(input, options) {
          if (input.purpose || calls >= found.limits.turn || !reserve(found, binding.account)) {
            yield { type: 'error', code: 'plan_budget', retryable: false }
            return
          }
          calls++
          yield* upstream.generate(input, options)
        },
      }
    },
  }
}

/** The CLI, the web host and the worker share this OS-local account store. */
export function openLocalPlans(
  home: string,
  now: () => number,
  transport?: Transport,
  providers: readonly PlanProvider[] = builtinPlans(now),
) {
  const dir = join(home, '.friday', 'being')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw Error('INVALID_BEING_PATH')
  const path = join(dir, 'plans.sqlite')
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error('INVALID_BEING_PATH')
  const file = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    fchmodSync(file, 0o600)
  } finally {
    closeSync(file)
  }
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON')
  const plans = planAccounts(db, now, providers, transport)
  return {
    ...plans,
    close() {
      plans.close()
      db.close()
    },
  }
}
