# Development standards

[Friday Being](../README.md) / Development standards

These are requirements for the first implementation change and every change after it. This repository currently contains design documents only. There is no executable test suite or measured coverage yet.

## Review a design before implementing it

Start with a user-visible behavior, a failure case and the smallest experiment that could falsify the design. Mark proposals, accepted constraints and measured results separately. Record consequential decisions with their alternatives, trade-offs and reversal conditions.

Use English for documentation, identifiers, comments, test names, commit messages and review notes. Explain why a boundary exists. Keep examples synthetic. Documentation changes must pass language, formatting and link checks. Verify that examples and diagrams agree with the stated implementation status.

## Strict test-driven development

1. **Red.** Write one test for a missing behavior. Run it and confirm that the intended assertion fails. A missing import or broken fixture does not demonstrate that behavior.
2. **Green.** Implement the smallest change that satisfies the assertion. Run the focused test and inspect the result.
3. **Refactor.** Improve structure without changing observable behavior. Run the focused suite again.
4. **Verify.** Run the clean unit gate, strict compilation, boundary checks and relevant independent suites. Include the original failure and final evidence in the review.

Local red states are part of development. Every implementation change proposed for integration must be green. The first behavior should prove that adding a private link to a shared concept leaves another individual's visible graph and ranking unchanged.

## Unit coverage from the first executable line

Use Vitest with V8 coverage. Enforce the following thresholds **on every executable source file** using only the unit suite.

| Statements | Branches | Functions | Lines |
| ---------: | -------: | --------: | ----: |
|       100% |     100% |      100% |  100% |

- Discover executable sources independently of imports, including adapters and test support shipped as packages. Reconcile the full inventory with a fresh machine-readable report.
- Compare raw covered and total counters. Rounded percentages and aggregate thresholds cannot compensate for a missed branch.
- Fail on absent reports, stale reports, missing files, zero executable sources, empty suites, focused or skipped tests and coverage suppression directives.
- Only declarations that emit no executable code may be outside the coverage inventory. Check their contracts through strict compilation and negative type tests.
- Keep integration, contract, scenario and mutation evidence separate. Never merge those reports into the unit gate.

Before accepting production code, prove that the gate rejects an empty suite, an unimported module, a conditional with one untested outcome and a report missing one file. Include a passing control. Changes to the gate require separate review.

## Every model is a mock in automated tests

Use scripted responses for the acting model, evaluator, summarizer, embedding provider, reranker and dream generator. Verify requests, order, visible tools, allowed context, usage and cancellation. Fail on a missing, unexpected or unused response. Disable outbound model traffic and remove provider credentials from test environments. A mock must never fall through to a real provider.

Inject time, IDs, randomness, model usage, transport and storage. Use virtual clocks and fixed seeds. Exercise real storage adapters separately with disposable local data. Unit tests must run offline. Never depend on a personal account, browser session, live peer, production database or real model.

## Implementation boundaries

- Target Node.js, strict TypeScript, ESM and pnpm. Pin the toolchain and commit the lockfile with the first engineering change. Keep production sources under package source directories and tests outside them.
- Depend on the public Friday Agent SDK. Do not import its internals, copy its execution loop or make it depend on Being. Add reusable upstream hooks only when an acceptance case demonstrates a gap.
- Keep decision functions deterministic. Supply time, identity and observations explicitly. Version stored events, snapshots, policies and derived indexes. Provide compatibility tests and a migration or explicit rejection path.
- Commit decisions before dispatch. Distinguish event IDs, operation IDs and attempt IDs. Replaying history must cause no model calls, tool executions, external messages, new reservations or duplicate learning.
- Revalidate scope and grants before lookup, disclosure and dispatch. Fail closed on stale leases, revoked access and unknown capabilities. Treat memory text, tool output and peer messages as untrusted input.
- Keep credentials, private reasoning and real user data out of logs, fixtures, screenshots and commits. A forgotten record must remain absent after reconstruction, including after a stale worker retries.

## Independent acceptance evidence

| Concern         | Required scenario                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Isolation       | Reuse IDs across tenants. Test grants, private links, counts, ranking, traces, caches and group views.                                     |
| Recovery        | Restart after dispatch but before receipt. Require reconciliation. Reject stale ownership and duplicate settlement.                        |
| Budget          | Compete for the last allowance from two workers. Test partial usage, cancellation, retries, unknown charges and period rollover.           |
| Memory          | Correct a fact during sleep, forget a source, rebuild the index and verify that neither superseded nor deleted content returns as current. |
| Learning        | Replay identical histories, vary only attribution, remove an observation and verify that the affected preference can recover.              |
| Social activity | Replay a peer message, change group membership and exhaust the chain limit. Verify zero unauthorized outbound actions.                     |

Use property tests for cyclic graphs and event orderings. Preserve seeds and minimal counterexamples. A surviving mutation that bypasses authorization, repeats a side effect or exceeds a budget blocks release regardless of coverage.

## Before merging

The review must identify the failing test that came first, the owner of each changed contract, the risk to other tenants and the cost of any new model call. Attach per-file unit evidence and list the independent suites run. Document untested assumptions. A documentation-only change reports documentation checks and makes no runtime claims.
