# Architecture

[Friday Being](../README.md) / Architecture

**Status · The [personal host](host.md) implements local memory, Psyche, Critic and a per-individual clock.**

The minimal loop has three parts. State projects the current phase, expectations and response strategy from recorded evidence. Memory stores private notes, feedback and scoped history. The loop admits a private turn or checks whether rest or a local notice is due. A [clock tick](lifecycle.md#local-lifecycle-in-04) uses only local operations. The acting model and the Critic still require separate budget checks.

This document defines responsibilities and acceptance criteria. The diagrams describe intended behavior. Interface names, storage engines and deployment topology remain open to implementation review.

## What persists

A **Being** is an individual with a stable identity, a private history and a lifecycle. Closing a chat, swapping a model or releasing a worker must preserve that identity. Friday is the default first individual. Every other individual has the same capabilities under its own grants.

| Object       | Identity and lifetime                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| Being        | One owner-scoped individual, potentially active for years                                              |
| Conversation | A sequence of messages with a particular audience. An individual may participate in several.           |
| Goal         | A desired outcome with an origin, priority, review time and stopping condition. It may span many runs. |
| Run          | A bounded unit of work executed by Friday Harness. A maintenance run may have no conversation.           |
| Worker       | A replaceable process that holds temporary authority to advance the individual                         |
| Body         | A local, containerized or remote execution environment selected through Friday Harness                   |

A run may end while its goal remains open. A conversation may be deleted while the individual continues to exist. Deleting an individual must revoke its execution rights and invalidate its private state according to the owner's retention policy.

## Dependency direction

Applications use Being to work with persistent individuals. Being consumes the public Friday Harness SDK. Friday Harness must remain independently usable.

```mermaid
flowchart TB
    Chat["Friday Chat"] --> Service["Being service"]
    Other["Other clients"] --> Service
    subgraph Being["Friday Being"]
      Service --> Mail["Mailbox and lifecycle"]
      Mail --> Decision["Goal selection and budget admission"]
      Memory["Memory network"] --> Decision
      Psyche["Learned preferences"] --> Decision
      Decision --> Context["Context and capability selection"]
      Observation["Committed observations"] --> Memory
      Observation --> Psyche
    end
    Context --> SDK["Friday Harness SDK"]
    Direct["Standalone Agent clients"] --> SDK
    SDK --> Provider["Model provider"]
    SDK --> Body["Policy and Body execution"]
    SDK --> Observation
```

The **Brain** is the reasoning role in an Agent run. Being supplies identity, relevant memories and goals. **Psyche** interprets evidence and adjusts attention and preferences locally. A private actor can request a [qualitative impression](psyche.md#self-observation-and-attention-in-05) through `introspect`. The host keeps state and scoring rules out of the actor’s system message. **Memory** stores the individual's history and links to shared knowledge. The **Body** carries out approved actions. Being never reimplements the model loop, tool authorization or sandbox.

### What belongs in Friday Harness

The general runtime owns one run's state machine, prompt assembly, model transport, per-run limits, tool approval, receipt handling, Skills, MCP integration and Body adapters. Applications that only need a coding agent can stop there.

Being needs public hooks for bounded context fragments, a scoped tool catalog, supported model options and committed observations. These are integration requirements. Check the SDK contract before using them. If a hook is missing, propose the smallest reusable change upstream. Keep personality, social goals, memory ranking and sleep scheduling in Being.

A memory can suggest a Skill or MCP tool. The host independently checks its configured version and current grants. A remembered tool name cannot install or authorize anything.

### What belongs in Friday Chat

The personal CLI and `@kinyo/being/client` use the same host in Being. It issues a shared grant for each owner session and revokes it when that session changes. Only the native runtime can decide to dispatch an operation.

Chat presents the conversations and the owner's controls. It can show a memory's source, offer corrections, suspend an individual and explain a budget decision. The service owns durable lifecycle and personal memory so a browser tab never has to remain open to schedule work.

Existing Chat data needs an authorized import. Preserve conversation boundaries, owner pins, corrections and deletion choices. Keep human-to-human encrypted messages outside automatic learning. A browser-bound credential requires an explicit unlock or separate delegation before unattended access. An unavailable key leaves maintenance pending.

## One event through the system

1. The host authenticates the sender and binds the tenant, individual, audience and purpose. The mailbox persists a unique event ID.
2. The scheduler acquires the individual's current lease. It checks suspension, pending operations, wake policy and the appropriate budget.
3. Memory builds an authorized index. Psyche can influence the order of eligible choices. The host supplies approved capabilities and an upper bound for the run.
4. Friday Harness performs the run. A write with a missing receipt remains uncertain. Being records that uncertainty and requests reconciliation before any repeat.
5. The service applies verified observations once, settles usage and schedules any follow-up. Delivery, memory updates and evaluation each have distinct deduplication keys.
6. The worker releases its lease. The next worker can resume from durable state without replaying a model call or external action.

A failed model call is evidence about that attempt. It does not prove that a previously dispatched tool failed. A confirmed tool receipt establishes the reported result. A separate observation may still be needed to verify the user's goal.

## State boundaries

| Record                   | Question it answers                               | Authority                            |
| ------------------------ | ------------------------------------------------- | ------------------------------------ |
| Transcript               | What did the participants see?                    | Conversation service                 |
| Context view             | What may this model see on this turn?             | Context builder under current policy |
| Memory graph             | What does this individual know, infer or dispute? | Versioned memory service             |
| Run journal and receipts | Which operations were admitted and observed?      | Friday Harness and the execution host  |
| Lifecycle log and ledger | Why did the individual wake and spend resources?  | Being scheduler and budget service   |

The in-memory run journal in the upstream SDK cannot provide a durable lifetime on its own. A persistent host must preserve operation identities and verified receipts across crashes. Until reliable recovery is available, unresolved operations stop for review.

## Deployment

**Personal.** Start with one Node.js process, local SQLite and a single writer per individual. A closed client leaves the host free to run authorized background work. If the host is off, due events wait. On restart, coalesce missed maintenance events before admitting work.

**Cluster.** Route events by tenant and individual to interchangeable workers. Persist mailboxes, revisions, leases and reservations in a transactional store. A stale worker cannot commit under an old lease generation. Remote executors need their own operation deduplication. Never rely on worker ownership alone to prevent repeated effects.

Multiple machines can resolve the same versioned capability catalog. Local credentials, execution environments and grants remain scoped. Each run records the selected versions. A catalog update cannot silently change an operation that is awaiting approval.

## First milestone

Build the smallest experiment that can disprove the design. Use a local private graph, a read-only team fixture, a virtual clock and a scripted Friday Harness adapter. The fixture represents an already approved team rule. Publication and distributed scheduling come later.

1. Alice records a missing receipt. Her next turn sees the entry immediately.
2. A verified result supersedes the uncertainty. Duplicate delivery leaves one update.
3. Close the session and restart the host. A new session sees the index entry and can retrieve the evidence without loading the entire transcript.
4. Bob finds the team rule. His results are identical whether Alice has zero or a hundred private links to it.
5. Revoke the team grant. Previously issued references stop resolving. Forget Alice's incident and rebuild the index. The incident stays absent.
6. With background allowance set to zero, prove that no paid maintenance call starts.

## Delivery order

| Step                                               | Observable result                                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1. [Memory](memory.md)                             | The first milestone survives a restart, a correction and an audience change.                               |
| 2. [Lifecycle](lifecycle.md)                       | A duplicate wake-up or worker replacement cannot duplicate a charge or silently repeat an uncertain write. |
| 3. [Sleep](memory.md#sleep-and-dreaming)           | A user correction during consolidation survives the next index rebuild.                                    |
| 4. [Psyche](psyche.md)                             | Two initially identical individuals acquire different, reversible preferences from different histories.    |
| 5. [Social activity](lifecycle.md#social-activity) | Peers exchange authorized knowledge within a shared conversation limit and independent owner limits.       |

The personal CLI supports real compatible models. The offline acceptance suite uses scripted responses. The local runner operates in the foreground. Distributed hosting and a UI remain outside this milestone. The [development standards](development.md) define what counts as evidence for each step.
