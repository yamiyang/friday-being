# Personal host

[Friday Being](../README.md) / Implementation

## Scope

The CLI runs a local TypeScript library for one trusted user. One process owns a dedicated SQLite database. The host selects the individual, the audience, the destination model and the allowed activities. Do not pass client-supplied scope, grants, receipts or budgets through to these methods. The first milestone has no HTTP listener, background timer or Chat data import.

The runtime depends on the public [Friday Agent SDK](https://github.com/yamiyang/friday) through a pinned local archive. The [CLI](../packages/being/src/cli.ts) uses the SDK's OpenAI-compatible provider, tool dispatch and authorization loop. No local shell or filesystem tools are exposed to the model.

## Open an individual

Use Node.js 22.18 or later. After running `pnpm build`, this example runs from the repository root as an ES module.

```js
import { DatabaseSync } from 'node:sqlite'
import { openBeing } from './dist/index.js'

const db = new DatabaseSync(':memory:')
const alice = openBeing(db, {
  scope: { tenant: 'personal', owner: 'owner-1', id: 'alice' },
  identity: { name: 'Alice', gender: 'female', persona: 'A careful editor' },
  now: () => 1000,
  allowance: { interactive: 1000 },
  learnFromOwner: true,
})

alice.record({
  event: 'lost-1',
  id: 'transfer',
  source: 'operation-7',
  expected: 0,
  label: 'upload',
  status: 'uncertain',
  detail: 'The connection closed before the receipt arrived.',
})
const view = { audience: 'owner', session: 'one' }
const [entry] = alice.directory(view, 'upload')
console.log(entry.label, alice.recall(view, 'upload', entry.ref).status)
db.close()
```

Use a private, writable database path for persistence. The supplied database and its backups are plaintext. The caller owns file permissions, encryption and closing the handle. Opening an empty database initializes schema version 1. The application ID and version reject unrelated or unsupported databases. The first open seeds the identity and the two allowances for each tenant, owner and individual. Later opens preserve the stored values. The default name is Friday.

## What a turn does

1. Call `send({ event, user, session, audience }, provider, signal?)` with a unique event ID. The SDK accepts a `ModelProvider`. The trusted host must select a permitted destination. A team turn requires a current team grant. Only the public name enters the team identity prompt.
2. An immediate SQLite transaction reserves the full run allowance before dispatch. One outstanding run per individual is permitted. Duplicate accepted events are rejected. A deferred event may be submitted again.
3. The memory plugin supplies a required data fragment before each inference. Up to four completed pairs from the current conversation stay in the handle. Switching sessions, audiences, revisions or grant generations prevents reuse of stale pairs. A new handle begins without transcript history.
4. The model can request `memory.read` with a current reference. When `learnFromOwner` is explicitly enabled, interactive private turns can also request `memory.remember`. The host approves only a bounded, current proposal through Friday Agent. Its source is the SDK operation ID. The new record is a private claim. The next inference sees the new index. No separate extraction model is invoked.
5. The host checks the current view before dispatch and delivery. A changed view can return `invalidated` without the answer. Cancel before dispatch to avoid spending. When usage is unknown, `unsettled` leaves the original reservation in place. A trusted owner may call `reconcile(event, verifiedUsage)` once after checking the charge. Never assume an interrupted call cost zero.

## Storage and retrieval

- A trusted writer uses `record` with an expected revision, immutable source and unique event ID. A correction uses the same node and source, the last returned revision and a new event. A verified observation needs a proof reference. The caller verifies the proof. The store retains current text and delivery fingerprints. It cannot reconstruct earlier text.
- An authorized directory contains up to twelve entries, with a slot for shared knowledge when mounted. It reads labels and status from an indexed projection. A case-insensitive label match seeds one weighted association hop with a factor of 0.6. Equal scores prefer recent revisions and then stable keys. Evidence is loaded only on lookup. Large-graph search and semantic matching remain open work.
- Supply approved records through `teamNotes` and enable access with `grantTeam(true)`. The host verifies provenance. A private association points to the ID of one of those records. No team records ship with the runtime. Publishing remains future work. References include the version, scope, audience, session, policy generation and relevant revisions. Every lookup recomputes the view. Revocation and later regrant never revive the old handles.
- `forget(id, revision)` removes all notes and links derived from that source and keeps tombstones for the affected IDs and source. Replaying the same source cannot restore it. Forgetting governs subsequent recall. Separate copies in external transcripts, backups, file pages and prior model requests require separate retention controls. A paraphrase from a different source is outside this guarantee.

## Budget boundaries

Both allowances start at zero unless seeded. The library reserves three times `maxOutput` before a turn. Its default is 64 per call. The CLI sets 2,048 per call and seeds 65,536 interactive output tokens at first open. The compatible adapter counts the full per-call allowance when a successful response omits usage. It refunds the unused portion after valid completion events. `maintain(event, provider)` requests a read-only review against the separate maintenance allowance. It never runs automatically. An unknown charge blocks further work until reconciled. Use `fund(amount)` to add interactive capacity when no event is pending. Balances are per individual. Shared payers, automatic rollover and pricing are outside this implementation.

## Why this shape

A SQLite transaction can cover a correction, deduplication and the source revision together. An indexed header table avoids loading all evidence into each prompt. A separate graph service or vector database would add a deployment dependency before there is recall or latency evidence for it. Revisit the store when ranking every visible header or serializing local writers becomes measurable overhead. Multi-host work requires fencing and durable action receipts. The current guard against settling a live request is process-local.
