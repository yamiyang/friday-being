<div align="center">
  <h1>Friday Being</h1>
  <p><strong>Give an agent a life beyond a single conversation.</strong></p>
  <p><a href="https://github.com/yamiyang/friday-harness">Friday Harness</a> &nbsp;·&nbsp; <strong>Friday Being</strong> &nbsp;·&nbsp; <a href="https://github.com/yamiyang/friday">Friday Chat</a></p>
  <p><a href="https://github.com/yamiyang/friday-being/actions/workflows/core.yml"><img src="https://github.com/yamiyang/friday-being/actions/workflows/core.yml/badge.svg?branch=main" alt="Build and tests on main"></a></p>
</div>

[Quick start](#quick-start) · [CLI guide](docs/cli.md) · [Memory](docs/memory.md) · [Psyche](docs/psyche.md) · [Lifecycle](docs/lifecycle.md) · [Contacts](docs/contacts.md)

Two agents can start with the same model and the same instructions. Give them different experiences. What should they do differently tomorrow?

Friday Being gives each agent a private history, a memory index, and a daily rhythm. Those experiences can change which memories it recalls and how it approaches the next task.

## How experience changes a decision

- **Recall.** The model sees a compact index. It can open a record for the evidence behind a memory.
- **Adapt.** A separate Critic reviews selected exchanges. Repeated corrections can shift a preference from answering directly to checking the evidence first.
- **Rest.** The local clock learns quiet hours. During rest, Being connects related memories and consolidates feedback without calling a model.

Ask _“How are you feeling?”_ The model can call `introspect` for a brief description of its state. Being uses its emotional state to choose the reasoning effort requested from the provider. Fatigue schedules background memory consolidation while the conversation continues. [How Psyche works](docs/psyche.md)

## Quick start

Install the [preview](docs/releasing.md) from npm with **one** of these names. Use Node.js 22.18 or later.

[`friday-being`](https://www.npmjs.com/package/friday-being) · [`@kinyo/being`](https://www.npmjs.com/package/@kinyo/being)

```sh
npm install -g friday-being@next
# or
npm install -g @kinyo/being@next
```

Both install `friday-being`. The `friday-being` package forwards to the same version of `@kinyo/being`. Both names expose the same runtime and `/client` API. Remove the previous global package before switching names to avoid a command conflict.

Start with `friday-being`. Being reads your Friday provider profile. For a new setup, set `FRIDAY_BASE_URL`, `FRIDAY_MODEL`, and `FRIDAY_API_KEY` for an OpenAI-compatible model with tool support.

To run from source, use Node.js 22.23.2 and pnpm 11.20.0.

```sh
git clone https://github.com/yamiyang/friday-being.git
cd friday-being
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

**Shared LocalBody is on by default.** Launch in a trusted project. Ordinary file edits persist. File contents may reach your provider. Host commands can reach outside the project. Use `friday-being --no-body` for conversation without workspace tools. [Review permissions](docs/cli.md#shared-localbody)

Type `/psyche` to inspect the next turn, `/critic` to see review costs, or `/exit` to quit. The CLI and Friday Chat discover the same [personal runtime](docs/runtime.md). It starts on demand and keeps the clock running after you close either client. Use `friday-being turns` to find a task and `friday-being shutdown` to stop an idle runtime.

> **Privacy and cost.** Local memory and [conversations](docs/host.md#long-conversations), including file contents and command output the agent has read, are stored in plaintext SQLite readable only by your account. Your provider can receive recalled evidence and excerpts for automatic reviews. The Critic has a separate daily budget. Set `FRIDAY_BEING_CRITIC_TOKENS=0` to disable it. [Budget controls](docs/host.md#budget-boundaries)

## The Friday ecosystem

[Friday Harness](https://github.com/yamiyang/friday-harness) executes each task. **Friday Being** carries experience between tasks. [Friday Chat](https://github.com/yamiyang/friday) lets you talk to several agents and inspect their memories in a browser.

The personal edition of Chat imports `@kinyo/being/client`. It shares the CLI’s local identities, memories, budgets and [workspace policy](docs/cli.md#shared-localbody). An online Being can exchange [encrypted messages](docs/contacts.md) even after Chat exits. Each session gets its own authorization. Chat stores transcripts separately and forwards decisions to Being.

## Contributing

Start with a behavior two agents should learn differently. Reproduce it with scripted models, then run `pnpm test` and `pnpm mutate`. See the [architecture](docs/architecture.md), [development standards](docs/development.md), and [verification record](docs/verification.md).
