# Personal host

[Friday Being](../README.md) / Implementation

## Scope

The [personal runtime](runtime.md) hosts the owner turns of the CLI and personal Chat under one trusted OS account. It checks the local clock once per minute. Embedded hosts can still open the library directly in a separate data directory. The host selects the individual, audience, destination model and allowed activities. Keep scopes, grants, receipts and budgets under host control.

The runtime depends on the public [Friday Harness SDK](https://github.com/yamiyang/friday-harness) through a pinned local archive. The [CLI](../packages/being/src/cli.ts) uses the SDK's OpenAI-compatible provider, tool dispatch and authorization loop. The CLI and the personal client both create a [shared local workspace](cli.md#shared-localbody) by default.

## Body access

An individual opened with `openBeing` has no Body by default. For an owner turn a trusted host can call `person.send(turn, provider, signal, { grant, review })`. Issue the grant with `createBodyAuthority` exported by `friday-being` so it belongs to the same SDK instance. Bind it to the tenant, `person.principal` and `turn.session`. The principal derives from the tenant, owner and individual ID. The adapter supplies the workspace. Keep all authorization objects out of serialized turns.

Private grants are automatic for the owner. Shared grants review sensitive operations. Omit `grant` for a turn without a Body. `tools` adds trusted tool providers. Borrowed grants require an expiry and review each action by default. A review callback receives the proposed action and a signal, and must resolve to true to permit it. The signal aborts when the turn is cancelled or reaches `turnTimeoutMs`. The default is 999 minutes. Memory proposals still follow their own validation and learning policy. The host revokes the grant and closes the adapter when done.

The conversation window depends on the terms of the loan. The same terms continue it, also after a restart. Different terms or no loan start an empty one and erase the old text. Revocation stops future access and cannot erase delivered replies or saved memories. Team turns reject Body grants. Maintenance, scheduled rest, the Critic and shared relays receive no local grant.

## Personal client

Import `openLibrary` from `@kinyo/being/client`. The trusted launcher calls `openLibrary(home, env)` once. The default workspace is the directory where the service starts. The optional third argument is a host-selected root. Never derive this value from an HTTP request. The client and CLI share the [personal host](../packages/being/src/personal.ts) for identity, allowance, learning, Critic and workspace policy.

Call `library.open(identity, provider)` for a connection. Read `connection.tools` to display its capabilities. Forward each turn through `connection.send(session, message, emit, signal)`. A pending `approval` event uses the matching tool ID. Relay the authenticated owner’s choice to `connection.approve(session, id, allow)`. A stale or mismatched decision returns false. Aborting the turn cancels a pending review. A turn without a result ends after 999 minutes with the code `TURN_TIMEOUT`, so a client needs no limit of its own. The provider's `timeoutMs` ends a silent request after 60 seconds by default, and one model response that never ends stops with `OUTPUT_LIMIT`. On shutdown abort live streams, wait for them to finish, await `connection.drain()` and then call `library.close()`.

Call `connection.connect(options)` to let the Being talk with [contacts](contacts.md).

Opening an identity for inspection never grants file access. A new conversation replaces the previous grant. Use `FRIDAY_LOCAL_EXEC=0` to disable commands or `FRIDAY_BEING_BODY=none` to omit the workspace.

`library.bodies` passes through Friday Harness's [transfer interface](https://github.com/yamiyang/friday-harness/blob/main/docs/sdk.md#transfer-bodies-to-an-agent). Call `bodies.list(name)` to read every Body and what one individual may do with it. `bodies.transfer(name, relationship, hours?, body?)` changes one, and the Body defaults to `local`. Agent saves the choice, applies expiry and issues or revokes grants. Being adds only the individual's identity and the host opt-outs. Transfer access only for an explicit choice by the authenticated owner and never expose it to the model. See the [modes](cli.md#change-what-friday-may-do).

## Display a turn

A client can show everything without knowing tool names, limits or error codes.

| Event                           | What to show                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `thinking`                      | The model is working                                                                                   |
| `reasoning` and `text`          | Model output                                                                                           |
| `system`                        | A message from the agent itself. Consecutive events continue one message                               |
| `tool`, `approval` and `result` | One call, matched by `id`. Use `title` instead of `name` if present and show `note` beside an approval |

A failed `send` returns `{ type: 'error', code, text, retry }`. Show `text` unchanged. It explains the cause and warns if an action may have run. Offer to send the message again only if `retry` is true. `code` is for logs and storage. `explainError(code, request)` returns the text for a stored code, or undefined for a code from elsewhere.

## Session history

In an owner conversation, a Being can use `session.list` to find its saved conversations, including inbound contact conversations, and `session.read` to look up their message text by reference. These read-only tools use the Being's own SQLite transcript and work through the CLI and Chat. Team and external contacts cannot invoke them.

The session list is ordered by latest recorded activity. Both tools paginate, with the newest messages returned first by page and in chronological order within each page. Older transcripts remain readable after an upgrade, with null timestamps and contact labels where those details were never recorded. Long messages can appear as marked excerpts. Tool arguments, tool output and compaction summaries are outside the dialogue these tools return.

## Long conversations

Each session and audience has its own stored conversation. Friday Harness [condenses it in levels](https://github.com/yamiyang/friday-harness/blob/main/docs/sdk.md#long-conversations) as the context fills, and the model can read any original message back with `context.recall`. Being stores the record, charges the summary requests and decides when the record must go.

Being prepares summaries ahead of time. When history passes 60 percent of its room, or after a turn grows the conversation, it condenses older turns and tool results in the background. The next request uses the prepared block. Recent history and summaries each target 15 percent of the remaining space after required input, leaving about 70 percent free. The newest tool result can exceed that target. A turn waits for an in-flight preparation or falls back to a blocking summary only when no prepared block is sufficient. Wrappers share the record identity, and a summary that loses a race is discarded rather than stored as an overlapping block. Overlaps left by older builds are retired when a window opens.

- **Storage** — Messages, tool results and summaries are kept as plaintext in the personal SQLite store with mode 0600, beside the memories. Nothing is removed by condensing.
- **Background preparation** — One preparation runs for a conversation at a time. Its allowance is prepaid from the interactive wallet without occupying the next turn, refunded for unused output and charged in full when the result is unknown. It is skipped when the remaining allowance cannot cover its budget. It stores nothing when the model fails or is cancelled; closing, ending the session, retracting a source or changing access cancels it. Set `backgroundCompaction: false` on `openBeing` to use only the blocking path.
- **Stopped turns** — A turn that fails, is declined or is cancelled stays in the conversation with its request, its tool calls and the reason it stopped, so the owner can simply write “continue”.
- **Retraction** — Forgetting a source, correcting a memory or changing team access erases every stored conversation of that individual in the same transaction. A summary could otherwise repeat the withdrawn text. A turn still in progress is invalidated. Learning a new fact keeps all conversations.
- **Ending one** — Call `person.endSession(session)` or `connection.endSession(session)` when the owner deletes a conversation. Learned memories stay. The terminal cannot resume a conversation, so it ends its own on exit.
- **Size** — `context` sets the space in UTF-16 units. `openBeing` defaults to 24,576. The personal host uses 96,000. Set `FRIDAY_BEING_CONTEXT` lower for a model with a small window.
- **Display** — While a blocking summary is written inside a turn, the agent says so in a `system` event; background preparation is silent. The summary itself is never emitted. A message that cannot fit returns `CONTEXT_LIMIT`.

## macOS Keychain

The CLI can look up an existing generic password without exporting it to the shell. For a saved Friday profile, create a private `~/.friday/being/keychain.json` with the following fields. Restrict it to the owner with mode 0600.

| Field       | Value                                                |
| ----------- | ---------------------------------------------------- |
| `baseURL`   | Exact trusted API root, including the version prefix |
| `apiKeyEnv` | The profile's key variable name                      |
| `service`   | Existing Keychain service name                       |
| `account`   | Existing Keychain account name                       |

Keep the actual password in Keychain. The CLI tries the environment first. A fallback requires an exact match for both the saved destination and variable name. Local controls such as `status` do not perform a lookup. An unavailable credential stops the request before model dispatch.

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

Use a private, writable database path for persistence. The supplied database and its backups are plaintext. The caller owns file permissions, encryption and closing the handle. Opening an empty database initializes schema version 4. The application ID and version reject unrelated or unsupported databases. The first open seeds the identity and the two allowances for each tenant, owner and individual. Later opens preserve the stored values. Opening a version 1, 2 or 3 store migrates it once, switching interactive wallets to unlimited. The default name is Friday.

## Hosted sessions

`createBeingSession(options, journal?)` serves custom hosts that provide their own journal. The underlying Agent SDK handles streaming, per-turn budgets and execution. The host supplies its own approved model, tool grants, identity, pinned notes, history and approval function. Each `send(message, review?, facts?)` uses a fixed snapshot of Psyche and a private read-only `introspect` tool. The actor receives recalled facts as untrusted reference data. Hosted recall keeps up to 24 entries and any additional exact matches at every fatigue level. A denied action records a stopped turn. Delivery success alone carries no quality rating.

The host owns a `BeingJournal` for exactly one individual. It supplies `now()` in epoch milliseconds, `read()` for chronological observations and `append(row)` to stage a completed outcome. Each observation holds completion time, delivery outcome and chosen strategy. The host should commit observations with the corresponding visible outcome. The projection uses the latest 128 observations. Omitting the journal creates an isolated in-memory session.

Use `inspectBeing({read, now})` in the owner interface to project the same Psyche values used for the next turn. An observation may include measured output usage in `cost` and a host-recorded `rested` flag. An older entry without these fields has unknown cost and contributes its normal time-decayed fatigue. Only expose the qualitative `introspect` tool to the model.

For local consolidation, `dreamLinks([{id, label}, ...])` accepts up to 64 authorized memory revisions in priority order. It finds overlapping terms and limits each revision to three links. The host controls timing, atomic storage and revocation. Resolve links against the current authorized memory set at display time.

The hosted adapter shares the private feeling tool and the Psyche computation with the terminal. It uses the host's existing memory store, context window and spending limits. It starts no CLI worker, scheduled rest, notifications or background Critic calls. The optional `extractMemory` helper runs a single statement with its own instructions, a 256-token output ceiling and no conversation tools. Use `openBeing` for direct control of a personal SQLite graph, lifecycle, separate wallet and Critic.

## Personal state

[The Psyche rules](psyche.md#what-ships-in-02) apply to private interactive turns. `psyche(domain?)` reads the projected state. `decision(event)` reads a versioned plan. `feedback(event, expectedRevision, rating, confidence?)` is a trusted host method. Keep it out of the tool catalog. `sleep()` performs local consolidation while the individual is idle. It does not dispatch the separately metered `maintain` operation.

## Critic configuration

The CLI reuses the compatible provider configuration for [automatic reviews](psyche.md#automatic-reviews). `FRIDAY_BEING_CRITIC_MODEL` selects a model at the same endpoint. `FRIDAY_BEING_CRITIC_TOKENS` sets a nonnegative daily admission limit. Set it to zero to disable the extra requests. Both `status` and `critic` expose counters without reading credentials.

Embedded hosts opt in with `critic: {}` in the options passed to `openBeing`. The default for an opted-in handle is the provider passed to `send`. To supply a separate trusted provider, use `critic: { provider, dailyTokens: 4096, timeoutMs: 5000 }`. The timeout accepts 1 through 60,000 milliseconds. Restrict the provider to a destination approved for private conversation excerpts. Keep configuration under host control. Use `person.criticStatus()` to inspect reservations and `await person.drain()` before closing SQLite. Calling `send` never waits for an assessment.

## What a turn does

1. Call `send({ event, user, session, audience }, provider, signal?)` with a unique event ID. The SDK accepts a `ModelProvider`. The trusted host must select a permitted destination. A team turn requires a current team grant. Only the public name enters the team identity prompt.
2. An immediate SQLite transaction reserves the full run allowance before dispatch. One outstanding run per individual is permitted. Duplicate accepted events are rejected. A deferred event may be submitted again.
3. The memory plugin supplies a required data fragment before each inference. Completed exchanges come from the stored conversation. See [Long conversations](#long-conversations).
4. During private interactive turns the model can request `introspect` with no arguments for a [qualitative impression](psyche.md#self-observation-and-attention-in-05). Pass the exact entry reference to `memory.read` for evidence. The fragment ID `memory:directory` returns only the currently visible labels and references. Unknown or inaccessible references return the same `UNAVAILABLE` tool error. The actor can change course within its existing budget. Invalid note fields return `INVALID_ARGUMENTS` before any write. The last budgeted model call advertises no more tools so the model can answer. When `learnFromOwner` is explicitly enabled, interactive private turns can also request `memory.remember`. The host checks the current view before granting a proposal and validates its size before recording it. Its source is the SDK operation ID. The new record is a private claim. The next inference sees the new index. No separate extraction model is invoked.
5. The host checks the current view before dispatch and delivery. A changed view can return `invalidated` without the answer. Cancel before dispatch to avoid spending. When usage is unknown, `unsettled` leaves the original reservation in place. A trusted owner may call `reconcile(event, verifiedUsage)` once after checking the charge. Never assume an interrupted call cost zero.

## Storage and retrieval

- A trusted writer uses `record` with an expected revision, immutable source and unique event ID. A correction uses the same node and source, the last returned revision and a new event. A verified observation needs a proof reference. The caller verifies the proof. The store retains current text and delivery fingerprints. It cannot reconstruct earlier text.
- An authorized directory contains up to twelve entries, with a slot for shared knowledge when mounted. It reads labels and status from an indexed projection. A case-insensitive label match seeds one weighted association hop with a factor of 0.6. In the default view equal scores prefer recent revisions and then stable keys. The private actor’s attention can change tie order and selection. Evidence is loaded only on lookup. Large-graph search and semantic matching remain open work.
- Supply approved records through `teamNotes` and enable access with `grantTeam(true)`. The host verifies provenance. A private association points to the ID of one of those records. No team records ship with the runtime. Publishing remains future work. References include the version, scope, audience, session, policy generation and relevant revisions. Every lookup recomputes the view. Revocation and later regrant never revive the old handles.
- `forget(id, revision)` removes all notes and links derived from that source and keeps tombstones for the affected IDs and source. Replaying the same source cannot restore it. Forgetting governs subsequent recall. Separate copies in external transcripts, backups, file pages and prior model requests require separate retention controls. A paraphrase from a different source is outside this guarantee.

## Budget boundaries

Both allowances start at zero unless seeded. A host passes `allowance: { interactive: null }` for an unlimited interactive balance, or a finite nonnegative integer to enforce a local cap. The library reserves `steps` times `maxOutput` before a turn. Steps are unlimited by default (`DEFAULT_STEPS = UNLIMITED_STEPS = Number.MAX_SAFE_INTEGER`); pass a finite `steps` (for example 300) to cap a turn. With unlimited steps the turn is bounded by the interactive wallet (unlimited when `null`) and the per-call `maxOutput`; `maxOutput` defaults to 64 per call. The CLI sets 2,048 per call and seeds the interactive allowance as unlimited at first open. The compatible adapter counts the full per-call allowance when a successful response omits usage. It refunds the unused portion after valid completion events. `maintain(event, provider)` requests a read-only review against the separate maintenance allowance. It never runs automatically. The library keeps an unresolved event pending by default. A trusted host can call `hold(event)` after execution has stopped. This frees the dispatch slot while preserving the entire debit and the original event ID. The CLI does this automatically when a turn returns `unsettled`. If the process crashed, use `friday-being hold EVENT` only after confirming no worker is still running the turn. Check `holds()` or the `held` list in `friday-being status`. Reconcile each event once with verified usage when the individual is idle. The ledger retains all reserves across restarts.

Use `fund(amount)` to add interactive capacity when a finite allowance is configured and no event is pending. It does nothing for an unlimited wallet. Balances are per individual. Shared payers, automatic rollover and pricing are outside this implementation.

## Why this shape

A SQLite transaction can cover a correction, deduplication and the source revision together. An indexed header table avoids loading all evidence into each prompt. A separate graph service or vector database would add a deployment dependency before there is recall or latency evidence for it. Revisit the store when ranking every visible header or serializing local writers becomes measurable overhead. Multi-host work requires fencing and durable action receipts. The current guard against settling a live request is process-local.

## Subscription account providers

An account provider is a `PlanProvider` plugin from `packages/being/src/plan.ts`. `builtinPlans(now)` registers the bundled ones, starting with `chatgpt`. Storage, per-Being selection, request budgets, the CLI `plan` commands and Friday Chat settings only use the plugin's metadata (`id`, `label`, `title`, `description`, `origin`, `limits`) and methods (`begin`, `expires`, `token`, `refresh`, `models`, `provider`). A provider owns its authorization callback, credential shape, model list and the `ModelProvider` it builds from an access token.

`openLocalPlans(home, now, transport, providers)` and `openLibrary(home, env, cwd, lane, providers, keychain)` accept an extra provider list and an optional Keychain lookup for an embedded host. Each account and selection is keyed by provider ID in `~/.friday/being/plans.sqlite`, so several providers can be connected side by side. Only owner-initiated direct conversations spend a selected account; `purpose` requests such as condensing, the Critic and contact traffic use the default provider instead. A provider's `limits` bound each account per turn and per UTC day, and the host reports `plan_budget` rather than falling back to another provider.

The Being library owns default model resolution. `modelConfig(home, env, keychain)` reads the owner's saved profile (`~/.friday/being/model.json`, written by `saveModelProfile` / cleared by `clearModelProfile`), then `~/.friday/config.json` with its environment variable or pinned Keychain entry, then `FRIDAY_BASE_URL` / `FRIDAY_MODEL` / `FRIDAY_API_KEY`. `openLibrary().open(identity)` without an explicit provider resolves this default on every turn, so a host never passes model settings. `openLibrary().describe(name)` reports `{ model, ready, channels }`: the effective model name, whether owner turns have a destination (a selected plan or the default), and whether a default provider is available for channels and background work. A host displays these values without interpreting them.

## Install a runtime plugin

An application can pass a list of `BeingPlugin` objects to `listenRuntime`. A command-line installation can set `FRIDAY_BEING_PLUGINS` to a JSON array of absolute `file:` URLs before the runtime starts. Each module exports `createPlugins({ home, env })` and returns its extensions.

```js
export function createPlugins() {
  return [
    {
      id: 'example.clock',
      tools() {
        return {
          name: 'clock',
          version: '1',
          tools: [
            {
              name: 'clock.read',
              description: 'Read the current time.',
              fields: [],
              write: false,
              approval: false,
              execute: () => new Date().toISOString(),
            },
          ],
        }
      },
    },
  ]
}
```

`tools` runs for each owner turn. Its context identifies the Being and, when present, the host's authenticated device binding. Hosted extensions should use both when selecting data to expose. Peer turns receive their own restricted capabilities. Register a channel adapter through the same plugin contract to attach message transports. An optional `close` hook releases resources when the runtime shuts down.

Plugin modules are executable Node.js code selected by the local operator. The paired application and model cannot load modules through messages or the runtime socket. Restart the runtime after changing its plugin configuration.
