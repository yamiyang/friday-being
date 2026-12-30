# Verification record

[Friday Being](../README.md) / Verification

Local measurements use Node.js 22.23.2, pnpm 11.20.0, SQLite and the pinned Friday Agent SDK. All model responses are synthetic. The unit gate covers the six executable TypeScript sources under `packages/being/src`. The SDK, development scripts, examples and independent checks are outside these counters.

## Test-first record

- The initial unfiltered projection changed Bob's view after adding Alice's private edge. Authorization now precedes normalization and ranking. A targeted mutation showed that an edge between two shared nodes also needs its own grant. A separate test now catches that case.
- The empty database had no version, identities or receipts. Repeated and out-of-order observations now use scoped event fingerprints and expected revisions. A sibling could originally return under a different source after forgetting. Tombstones now include every affected ID.
- A bare Agent run had no dynamic directory, could start maintenance without a separate allowance and could return stale data after revocation. The host supplies a scoped plugin, reserves before dispatch and checks the current view before delivery.
- An interrupted model initially released an unknown charge. The ledger now holds it until explicit settlement. Two handles cannot free the same active reservation.
- The model could not create a private memory during conversation. The opt-in tool now stores a claim without promoting it to verified evidence. A subsequent inference sees the updated directory.

## Unit measurements

All four counters are fully covered in each file. The following are raw covered and total counts.

| Source    | Statements | Branches | Functions |   Lines |
| --------- | ---------: | -------: | --------: | ------: |
| cli.ts    |      85/85 |    56/56 |       6/6 |   76/76 |
| graph.ts  |      23/23 |    14/14 |       7/7 |   17/17 |
| index.ts  |      80/80 |    65/65 |     15/15 |   71/71 |
| ledger.ts |      35/35 |    36/36 |     10/10 |   31/31 |
| memory.ts |      46/46 |    33/33 |     12/12 |   37/37 |
| store.ts  |      85/85 |    46/46 |     18/18 |   77/77 |
| Total     |    354/354 |  250/250 |     68/68 | 309/309 |

- `pnpm controls` checks empty, incomplete, unimported, omitted and stale coverage, plus a passing control.
- `pnpm test` builds declarations, checks types and runs 49 unit tests. It then runs six independent checks without collecting coverage. These include a file-backed restart, two connections competing for the last allowance, 100 hidden associations, import boundaries and seeded graph and delivery properties.
- `pnpm mutate` rejects 11 selected changes in a disposable copy. This is a targeted test of authorization, forgetting, reservations, settlement and learning permissions.
- `pnpm pack:cli` installs the archive offline in an isolated directory, runs the actual command with a synthetic streaming gateway and checks memory and allowance across separate processes.

No live provider, encrypted chat import, operating-system crash, multi-process lease, autonomous scheduling or production billing behavior was tested. The [personal host guide](host.md) describes assumptions and recovery limits.
