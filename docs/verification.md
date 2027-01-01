# Verification record

[Friday Being](../README.md) / Verification

Local measurements use Node.js 22.23.2, pnpm 11.20.0, SQLite and the pinned Friday Harness SDK. All model responses are synthetic. The unit gate covers the twenty-one executable TypeScript sources under `packages/being/src`. The SDK, development scripts, examples and independent checks are outside these counters.

## Personal runtime

The runtime build passed 331 unit cases across 21 executable source files with 100% statements, branches, functions and lines. Ten independent checks also passed. The tests use temporary homes, mock providers, real local sockets and SQLite. Regression cases include overlapping starts, conflicting IDs, concurrent individuals, interrupted writes, stale approvals, disconnect versus cancel, one-shot channel delivery, local workspace restrictions per-client Critic ceilings, channel registration, device rotation, isolation, named signer routing, delegated result suppression, encrypted enrollment and shutdown. OS credential stores use injected test doubles. Real keychain prompts and login behavior were not tested.

## Test-first record

- The initial unfiltered projection changed Bob's view after adding Alice's private edge. Authorization now precedes normalization and ranking. A targeted mutation showed that an edge between two shared nodes also needs its own grant. A separate test now catches that case.
- The empty database had no version, identities or receipts. Repeated and out-of-order observations now use scoped event fingerprints and expected revisions. A sibling could originally return under a different source after forgetting. Tombstones now include every affected ID.
- A bare Agent run had no dynamic directory, could start maintenance without a separate allowance and could return stale data after revocation. The host supplies a scoped plugin, reserves before dispatch and checks the current view before delivery.
- An interrupted model initially released an unknown charge. The ledger now holds it until explicit settlement. A CLI regression test reproduced a blocked second message after a gateway error. The host now detaches a stopped turn from the dispatch slot while preserving its debit. Two handles cannot free the same active reservation.
- The model could not create a private memory during conversation. The opt-in tool now stores a claim without promoting it to verified evidence. A subsequent inference sees the updated directory.
- Node printed a pending SQLite warning after the first prompt. The installed CLI test merges stdout and stderr to check the startup order. The unit test also checks that immediate exit makes no model request.
- The first Psyche test retrieved the latest claim after an interruption. Now an unresolved note wins a relevance tie under the verification strategy. A second test exposed saturation after twenty consecutive deliveries. The revised response discounts earlier events while preserving slower mood.
- Two individuals with identical candidates and distinct ratings diverged after a file-backed restart and a simulated day. Disabling affect and learning yielded identical rankings. Correcting the original rating restored agreement. The checks also cover a failed plan transaction, a failed settlement transaction, feedback replay, source withdrawal and isolation.
- A disposable upgrade from the 0.1.3 archive to 0.2.0 preserved a synthetic claim, a funded balance and an outstanding hold. Older runs did not seed invented psychological outcomes.

- A correction originally triggered only two actor calls. The new test checks a third, isolated assessment without tools or memory context. A blocked evaluator leaves the chat responsive. Failure injection tests cover invalid content, SQLite admission failure, timeout, manual corrections and stale views.
- A targeted mutation let Critic knowledge survive a human correction. The regression now checks that curiosity also returns to baseline. A complaint following an interrupted request cannot be attributed to an earlier delivery.
- A separate offline upgrade from 0.2.0 to 0.3.0 preserved the wallet. Two CLI processes shared the same temporary store and a 1,600-token review allowance. While the first assessment was pending, the second process completed both chat turns. Exactly one review ran and settled for 130 synthetic tokens.

- Lifecycle tests began with the missing neutral state, rest transition and private associations. Virtual clocks cover inactivity, changing routines, interrupted recovery and repeated rewards. A surviving mutation exposed a stale availability signal between ticks. The regression reads state before the next heartbeat.
- An independent file-backed check repeats a local hour at the end of daylight saving time. The installation test reproduced a failed tick while another process held the SQLite writer lock. The CLI now waits through brief contention.

- A disposable 0.3.0 to 0.4.0 upgrade preserved the synthetic note rows, strategy preferences, held reservation and wallet. The new process recalled the old claim with a fresh session reference. Another process requested a stop and the foreground runner exited cleanly at the next minute check.

- The 0.5 tests first observed different system messages for different states and a rejected `introspect` call. The revised actor sees identical instructions and tool definitions across moods. Tests cover fixed impressions, revoked grants, forged arguments, repeated observations and individual isolation.
- Three counterexamples exposed unchanged evidence lookup, an unreachable second-hop note and a full directory under fatigue. The new behavior is exercised without calling `introspect`. A stale reference cannot open a note outside the narrower view.
- A file-backed check loads a version 1 plan alongside a new version 2 decision. A separate offline upgrade from 0.4.0 preserved synthetic notes, preferences, active history, held usage and funding. The installed CLI check verifies a streaming tool call, the exact qualitative tool reply and the charge for both model calls.

- A plain Agent session lacked introspection and left the host journal empty. Hosted tests now cover observation recovery, session isolation, time decay, concurrent calls, fatigue, retained permissions and an isolated memory extraction with no tools.

- The CLI initially exposed only memory and introspection. The shared workspace tests now exercise real files in temporary projects, explicit opt-out, terminal opt-out, sensitive confirmation, refusal, cancellation and the separation of principals and sessions.

- The personal client initially reported only memory and introspection. Its tests now exercise the same workspace policy as the CLI, including cross-session isolation, live single-use approvals, cancellation, failed delivery and host opt-outs. The Chat browser suite compares the complete provider request to an installed CLI request.

- A model that passed the context fragment ID to `memory.read` used to stop the turn. Tests cover both empty and populated directories, team isolation, unavailable references, a corrected lookup and a final answer within the original call budget.

- Contact tests run two Beings over an in-memory relay and call a scripted third-party agent. They cover forged identities, forged and expired signatures, consent loops, several Bodies with different owners, unaccepted plain channels, cancellation, queue limits and a restart with an open write.

- Version 3 tests cover effort selection, equal-valence impressions, autonomous evaluation, stable recall during a concurrent dream and atomic recovery after failed consolidation. Fatigue no longer prunes recall.

## Unit measurements

All four counters are fully covered in each file. The following are raw covered and total counts.

| Source        | Statements |  Branches | Functions |     Lines |
| ------------- | ---------: | --------: | --------: | --------: |
| cli.ts        |    205/205 |   166/166 |     18/18 |   184/184 |
| client.ts     |    182/182 |   104/104 |     39/39 |   161/161 |
| critic.ts     |      75/75 |     78/78 |     17/17 |     66/66 |
| dream.ts      |      34/34 |       8/8 |       9/9 |     26/26 |
| graph.ts      |      23/23 |     14/14 |       7/7 |     17/17 |
| hosted.ts     |      33/33 |     22/22 |     14/14 |     29/29 |
| index.ts      |    248/248 |   176/176 |     57/57 |   208/208 |
| ledger.ts     |      72/72 |     70/70 |     15/15 |     63/63 |
| lifecycle.ts  |      79/79 |     49/49 |     17/17 |     66/66 |
| memory.ts     |      74/74 |     67/67 |     19/19 |     63/63 |
| personal.ts   |      12/12 |     14/14 |       7/7 |     12/12 |
| psyche.ts     |    134/134 |     81/81 |     21/21 |   118/118 |
| social.ts     |    213/213 |   129/129 |     48/48 |   177/177 |
| store.ts      |    100/100 |     59/59 |     21/21 |     89/89 |
| tasks.ts      |      19/19 |       2/2 |     11/11 |     18/18 |
| web.ts        |      29/29 |     16/16 |       9/9 |     25/25 |
| transcript.ts |      43/43 |     16/16 |     14/14 |     40/40 |
| Total         |  1575/1575 | 1071/1071 |   343/343 | 1362/1362 |

- `pnpm controls` checks empty, incomplete, unimported, omitted and stale coverage, plus a passing control.
- `pnpm test` builds declarations, checks types and runs 331 unit tests. It then runs ten independent checks without collecting coverage. These include a file-backed restart, two connections competing for the last allowance, 100 hidden associations, import boundaries and seeded graph and delivery properties.
- `pnpm mutate` rejects 81 selected changes in a disposable copy. This is a targeted test of authorization, forgetting, reservations, settlement, learning permissions, feedback attribution, consolidation, attention, Critic attribution, daily admission, scheduling, contact consent, private associations, introspection, instruction isolation, contact identity, owner consent, channel encryption and turn order.
- `pnpm pack:cli` installs the archive offline in an isolated directory, runs the actual command with a synthetic streaming gateway and checks memory, interrupted turns, Critic SSE requests and settlement across separate processes.

No live provider, encrypted chat import, operating-system crash, distributed lease, external notification delivery or production billing behavior was tested. The [personal host guide](host.md) describes assumptions and recovery limits.
