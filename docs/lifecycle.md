# Lifecycle and budgets

[Friday Being](../README.md) / [Architecture](architecture.md) / Lifecycle

A Being can keep a promise after a chat closes. It needs a durable goal, a reason to wake, authority to act and a limit on spending. It can wait indefinitely without holding a worker or making a model request.

## Local lifecycle in 0.4

Each individual has a clock, a private event history and three observable states.

| State      | Transition                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `dormant`  | The first admitted private interactive turn wakes the individual. A clock tick cannot wake a new individual. |
| `awake`    | A scheduled or explicit rest can begin when the wallet has no pending run.                                   |
| `sleeping` | The next admitted private turn interrupts sleep. Otherwise the individual wakes after two elapsed hours.     |

`life()` projects state without dispatching work. `tick()` checks for a due action once. `start(options, notify)` checks immediately and then once per minute until `stop()` changes the individual's persisted stop counter. Wait for the runner to finish before closing its database. A stopped clock skips missed rest windows. A completed rest can still be observed after a restart.

### Schedule

A private turn records its time and a digest of its event ID in the same transaction as its reservation. Team turns, maintenance, repeated requests and deferred requests add no observations. Upgrades start with an empty contact history. Existing memories, feedback and balances remain available.

Use the system time zone or the host's `timeZone` setting. Start at 03:00 local time. Once the last 30 days include five distinct active dates, count each occupied date and hour once. Choose a two-hour window starting at a whole hour from midnight through 06:00. Minimize the total occupied hours plus 0.05 per hour of distance from 03:00.

The first hour of the window must contain an eligible tick at least 30 minutes after the last contact. The local date and a 20-hour minimum interval prevent repeated rest credits across restarts and clock changes. The start of rest commits feedback consolidation and [private associations](memory.md#sleep-and-dreaming) together. Manual `sleep()` can repeat consolidation. Only uninterrupted rest earns a recovery benefit.

### Contact and consent

The host supplies two independent flags to `tick`. Both default to false. `available` attests that the owner could reach the individual through this channel. A missing heartbeat for more than 90 minutes or an explicit false resets the observation window. `allowCheckIn` authorizes a local notice. The CLI sets both only with `FRIDAY_BEING_CHECKINS=1`.

Before five active dates, expectation is zero. Thereafter it is the active date count divided by one plus elapsed days between the first and last sampled contacts, capped at one. After one observed day of silence, disappointment rises over four days, scaled by expectation and a 14-day half-life. This is a heuristic. Availability says nothing about the owner's intentions.

At a score of at least 0.35, an eligible tick between 09:00 inclusive and 20:00 exclusive can return `notice: 'check-in'`. The runner delivers it to the host callback. SQLite records the claim before delivery, once per absence and at most once in seven days per individual. A failed callback can lose the notice. No chat transport, inference or retry occurs. The terminal simply prints a short invitation.

## Extended lifecycle proposal

The remaining sections describe possible distributed execution and budget policies beyond the local runner.

### When to wake

The mailbox receives human messages, authorized peer messages, goal deadlines, selected environment changes, operation results and maintenance requests. Each event carries a unique ID, a destination, a causal origin and a policy scope. Record the original origin across delegation. An incoming message alone grants no tool access.

| State     | Work allowed                                            | How it changes                                                 |
| --------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| Idle      | Retain durable state without an active worker           | An eligible event requests a wake-up                           |
| Awake     | Review pending work, grants and budgets                 | Choose a run, maintenance or idle                              |
| Working   | Advance an admitted goal using Friday Harness             | Finish, wait for a dependency or reconcile an uncertain action |
| Waiting   | Keep a pending result, approval or budget condition     | A verified result or authorized change enables review          |
| Sleeping  | Consolidate a bounded memory batch and optionally dream | Checkpoint, yield to a user or return to idle                  |
| Suspended | Accept owner controls and settle prior obligations      | Explicit owner resume enables review                           |
| Archived  | Retain permitted records with scheduling disabled       | An authorized restore revalidates grants                       |

These states describe the individual. A run has its own execution state. Sleeping is active maintenance. Idle costs no model tokens. A missing approval can block one goal while unrelated permitted work remains eligible.

Owner suspension stops new dispatches, cancels cancellable work and preserves uncertain external outcomes for reconciliation. A timer or peer cannot resume an owner-suspended individual.

## Scheduling and recovery

A worker claims a lease with a generation number before committing changes. Check both the generation and the expected state revision. Concurrent external operations may complete in any order. Feed their results back through the mailbox and correlate each with its original operation.

Persist accepted state changes and pending dispatches together. Delivery may repeat. Keep separate identifiers for the originating event, logical operation and individual attempt. A replacement worker verifies the result of an uncertain write before considering another attempt. If verification is impossible, surface uncertainty and wait for review.

A model response, tool receipt and goal outcome describe different things. Losing one must not fabricate the others. Replay applies recorded observations without dispatching a tool, contacting a model, sending a message or spending again.

## Who pays

The owner grants a ceiling for a period. A Being receives a share, and each activity has a limit. The host binds the payer and policy. A model cannot reclassify background work as interactive work.

| Activity                        | Typical charges                                                |
| ------------------------------- | -------------------------------------------------------------- |
| Interactive                     | User requests, index tokens, recalled evidence and responses   |
| Delegated work                  | Continued work on owner-approved goals                         |
| Exploration and social activity | Self-initiated research and permitted conversations            |
| Maintenance                     | Extraction, embeddings, evaluation, consolidation and dreaming |

Protect an interactive reserve. Default to zero paid background activity until the owner allocates an allowance. Local bookkeeping may continue with no paid calls. Learned resource pressure can encourage thrift. Only the ledger grants spending authority.

### Reserve before dispatch

1. Estimate the maximum charge from bounded input, maximum output, provider pricing and any separately priced work. Keep token and currency limits distinct. Decline unbounded paid work when a hard ceiling applies.
2. Reserve capacity atomically across the owner, individual, activity and conversation limits. Count outstanding reservations as committed capacity. Supply the run with a compatible step and output limit.
3. Settle once against verified usage. Release unused capacity when the final charge is known. An interrupted stream may have incurred costs. Hold the unresolved amount pending reconciliation.
4. Recheck on each new attempt. A retry that can incur another charge needs capacity of its own. A duplicate receipt cannot settle twice. A period rollover preserves outstanding obligations.

**Example.** A daily allowance of 100,000 tokens protects 70,000 for interactive work. Background jobs have spent 22,000 and reserved 6,000. Only 2,000 remain available to new background jobs. A proposed 3,000-token discussion waits even when two workers request it simultaneously.

## Social activity

The long-term goal is autonomous collaboration within explicit owner grants. Each party decides whether to engage. For conversations across owners, each side pays for its own permitted actions unless both have authorized a different agreement.

Carry a conversation ID, causal chain, remaining turn allowance and expiry across replies. Bound fan-out, rate and depth. Stop on cancellation, repeated messages, exhausted limits or lack of new information. A peer reply cannot restart an exhausted chain. Do not spend another model call merely to say the budget ran out.

Reading, messaging and publishing are distinct grants. A Being may privately remember why it trusts a collaborator while sharing only an approved team conclusion. Group membership changes invalidate old context views.

## Owner visibility

An owner should be able to inspect why an individual woke, which goal it pursued, which budget paid, what was sent and what remains uncertain. Expose sanitized decision records, action receipts and source references under the same access policy as the underlying records. Keep private reasoning, credentials and unrelated memories out of diagnostics.
