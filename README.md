# Friday Being

**What should an agent remember when the conversation ends?**

Friday Being explores how a digital individual can carry memories, relationships and unfinished goals across many conversations. [Friday Agent](https://github.com/yamiyang/friday) handles each task. Being preserves the history that connects those tasks, even when the model or worker changes.

[Architecture](docs/architecture.md) · [Memory network](docs/memory.md) · [Lifecycle and budgets](docs/lifecycle.md) · [Learning and behavior](docs/psyche.md) · [Development standards](docs/development.md)

## Start a conversation

Use Node.js 22.23.2 and pnpm 11.20.0. From a clean checkout, run the following commands.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

Friday Being reads the provider from `~/.friday/config.json` and the secret from the environment variable named by `provider.apiKeyEnv`. If you already use Friday Agent, open the same configured terminal. Without a profile, set `FRIDAY_BASE_URL`, `FRIDAY_MODEL` and `FRIDAY_API_KEY` in your shell. Supply the API root including its version prefix. Use a model that supports OpenAI-compatible tool calls.

The first message contacts the configured gateway and can incur charges. Type `/exit` to quit. The [personal host](docs/host.md) allows the model to save private claims. It sends memory labels and requested evidence to the configured provider. SQLite stores private data in plaintext under `~/.friday/being/memory.sqlite`. A fresh installation contains no seeded memories.

## Install the terminal command

```sh
pnpm pack:cli
npm install -g --ignore-scripts ./dist/friday-being-0.1.0.tgz
friday-being chat
friday-being run "What do you remember about my preferences?"
FRIDAY_BEING_NAME=Alice friday-being chat
```

The archive bundles the V3.1 Agent SDK. Friday is the default individual. Changing `FRIDAY_BEING_NAME` selects a different identity, memory space and allowance.

| Command                             | Purpose                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `friday-being status`               | Inspect the remaining allowance and any pending event without calling the model |
| `friday-being memory`               | Inspect the current directory without loading full records                      |
| `friday-being fund 8192`            | Add 8,192 output tokens to the local interactive allowance                      |
| `friday-being reconcile EVENT USED` | Settle an interrupted turn with the event ID and verified total output usage    |

Each new CLI individual starts with 65,536 interactive output tokens and zero maintenance allowance. Each turn reserves 6,144 output tokens for up to three calls. This local guard excludes input costs and cannot cap the provider bill. Unresolved calls keep their reservation. Check the gateway before reconciling. The host never resends a failed request automatically.

Run `pnpm controls`, `pnpm test` and `pnpm mutate` to verify a checkout. Automated tests are offline and use synthetic models. See [verification](docs/verification.md).

## Design goal · A decision worth remembering

The following scenario motivates future work on sleep and publishing. Alice sends a file update to a remote machine. The connection drops before the receipt arrives. Did the write happen?

**While awake**, Alice records the uncertainty. A later check finds the original receipt. She links it to the incident and marks the write as confirmed.

**During sleep**, Alice connects the incident to similar cases. She proposes a team rule to check the original operation before repeating a write. The owner approves sharing that rule. The incident details stay private.

**In a new conversation**, Bob asks about a missing receipt. His memory index points to the team rule. He can retrieve the approved explanation. He cannot follow a link into Alice's private history.

**Can one individual learn from another without gaining access to their private history?** That is the first question we want to test.

## Where Being fits

| Project                                            | Responsibility                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [Friday Agent](https://github.com/yamiyang/friday) | Executes a bounded run, calls models, checks permissions and dispatches tools through a Body.                        |
| **Friday Being**                                   | Decides when to start a run, what the individual remembers and when to defer work to stay within the owner’s budget. |
| Friday Chat                                        | Gives people a place to talk to individuals, manage them and inspect what they remember.                             |

An application can use Friday Agent directly. Being adds a longer lifetime without requiring other Agent clients to adopt its ideas about memory or personality.

## Design commitments

- **Remember the index.** Keep recent conversation and a compact map of long-term memory in context. Follow references when the details matter.
- **Learn from outcomes.** Let repeated experiences shape preferences. Keep a record of which evidence changed a choice.
- **Spend within limits.** An individual can decline work, sleep or wait. Background activity has a separate allowance and cannot spend the owner's interactive reserve.
- **Share deliberately.** Individuals can refer to the same knowledge while keeping their associations, disagreements and personal histories private.

## Start with the smallest experiment

The [first milestone](docs/architecture.md#first-milestone) follows one decision through a correction, a restart and a change of audience. Later experiments add autonomous wake-ups, sleep, learned preferences and social interaction.

Design contributions are welcome. A useful proposal describes an observable behavior, a counterexample and a way to test both using scripted models. See the [development standards](docs/development.md) before proposing an implementation.
