# Friday Being CLI

[Friday Being](../README.md) / [Personal host](host.md) / CLI

## Background messaging

`friday-being channels-status` reports the selected mailbox without probing a provider. Use `enroll` and `unenroll` to control [unattended restoration](runtime.md#opt-in-to-unattended-restoration) on this OS account. Use `serve` to bring enrolled mailboxes online without opening Chat.

## Start a conversation

Use Node.js 22.23.2 and pnpm 11.20.0. From a clean checkout, run the following commands.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm start
```

Friday Being resolves the default provider in this order: the owner's saved model profile (`~/.friday/being/model.json`, written by a host such as the Chat model plugin), then the provider in `~/.friday/config.json` with the secret from the environment variable named by `provider.apiKeyEnv`, then `FRIDAY_BASE_URL`, `FRIDAY_MODEL` and `FRIDAY_API_KEY`. If you already use Friday Harness, open the same configured terminal. Supply the API root including its version prefix. Use a model that supports OpenAI-compatible tool calls. A Being's selected subscription plan replaces this default for owner-initiated conversations only.

On macOS, a [Keychain reference](host.md#macos-keychain) lets the CLI use a saved credential even when launched outside your interactive shell. An explicit environment key takes precedence.

At `You >`, type a message and press Enter. Node.js may print a SQLite experimental warning before the welcome message. The first message contacts the configured gateway and can incur charges. Type `/exit` to quit without sending another request.

The [personal host](host.md) allows the model to save private claims. It sends memory labels and requested evidence to the configured provider. In private chat the model can request a brief impression of how it feels through a read-only tool. SQLite stores private data in plaintext under `~/.friday/being/memory.sqlite`. A fresh installation contains no seeded memories.

## Shared LocalBody

The personal CLI and Friday Chat both use this policy. Start in a trusted directory. The CLI shares the current directory with the selected individual for this invocation. Files persist. The host releases the grant on exit. The target selected with `friday body use` applies to Friday Harness only.

```sh
friday-being
friday-being run "Read README.md and summarize the setup steps."
friday-being --no-body
FRIDAY_LOCAL_EXEC=0 friday-being
```

Ordinary file reads, edits and simple inspections such as `pwd`, `ls` and `git status` run automatically. The model provider may receive file contents and command output. Sensitive actions such as changing `package.json` and running general shell commands need a terminal confirmation. Only `y` or `yes` approves the displayed action. Without a terminal the CLI denies it. Declining ends the turn and leaves chat open.

A command runs with your account permissions and can reach outside the project. Set `FRIDAY_LOCAL_EXEC=0` to remove the terminal. Set `FRIDAY_BEING_BODY=none` before launching either app for a conversation without workspace tools. In the CLI, use `--no-body` to remove both file and terminal tools while retaining private memory and introspection. Use `--trust` only when you intend to skip all Body confirmations for that invocation. For one-shot use, place either flag after `run` and before the message. The flags are mutually exclusive.

### Change what Friday may do

You own this computer and lend it to each Being separately. Shared is the default. Change one Being in its Friday Chat profile or with the `friday` command. A change never affects another Being.

```sh
friday body mode private --being River
friday body mode borrowed --hours 8 --being River
friday body mode shared --being River
friday body mode shared --being River --body build
friday body mode none --being River --body build
```

`private` gives that Being full trust. File changes and host commands run without confirmation. `borrowed` asks before each action and ends after 1 to 720 hours. After that the conversation continues with no workspace tools until you choose again. Each Being has its own file in `~/.friday/local-body/`. The command without `--being` changes Friday Harness only. A change applies to the next message and starts a fresh context window. Long-term memory is unaffected.

A Being can use several Bodies in one conversation. Add `--body NAME` to lend any entry from `friday body list`, such as an SSH host. Everything except LocalBody starts at `none`. Each call names its Body and follows that Body's own mode. Set `FRIDAY_BODY_EXEC=1` to offer a terminal on the others. They connect on first use and their files are temporary.

## Let Friday rest between conversations

An individual starts dormant. The first admitted private message wakes it. The [personal runtime](runtime.md) runs the clock once it starts. The standalone foreground clock remains available with `friday-being start`. Use one clock at a time.

```sh
friday-being life
friday-being tick
friday-being stop
```

`life` reads the state. `tick` runs one scheduling check. `stop` asks the foreground clock to exit within one minute. Ctrl+C stops it immediately. Installation starts no services. Use the same `FRIDAY_BEING_NAME` and time zone in both terminals.

Rest initially starts at 03:00 in the system time zone. Override it with `FRIDAY_BEING_TIMEZONE=Asia/Shanghai`. After five active days, the clock looks for a quieter window. Rest links related private memory labels, consolidates feedback and reduces fatigue. A message wakes Friday immediately. A full rest adds a temporary lift in pleasure. Scheduling and consolidation use no model tokens.

Local check-ins are optional. Run `FRIDAY_BEING_CHECKINS=1 friday-being start` only when this terminal is available to receive them. After a sustained break in a learned routine, Friday can print one invitation to resume the conversation. The CLI sends nothing to external services. See [the local lifecycle](lifecycle.md#local-lifecycle-in-04) for timing and privacy limits.

## Automatic reviews

Friday Being can learn from a correction without a rating command. The personal CLI enables a separate Critic request for selected private exchanges. It uses the configured model and endpoint by default. The Critic receives short excerpts of the request, answer and applicable follow-up. Reviews can incur additional provider charges. A reply appears without waiting for the review.

Each individual has a separate daily allowance of 8,192 input and output tokens, up to eight attempts per UTC day and 256 output tokens per attempt. The local estimate cannot guarantee a provider billing ceiling. Use `/critic` during chat or `friday-being critic` in your shell to check usage. The [Critic policy](psyche.md#automatic-reviews) explains when a review can change behavior.

```sh
FRIDAY_BEING_CRITIC_TOKENS=0 friday-being
FRIDAY_BEING_CRITIC_TOKENS=4096 FRIDAY_BEING_CRITIC_MODEL=small-judge friday-being
```

The first command disables reviews for this launch. For the second, replace `small-judge` with a model available at your configured endpoint.

## See what changed

Ask Friday how it is doing. During a private conversation, the model can call `introspect()` and receive a short impression such as “Calm and steady.” The system message lists the tool name. Internal scores, reward rules and the current strategy stay out of the acting model’s instructions. Tool use depends on the model. Reading the impression is local. The model call that follows it uses the normal turn budget.

For an owner’s view, enter `/psyche` to inspect the state for the next turn. A busy conversation can narrow the memory directory. After an interruption, opening a note can surface other records with the same label and a different evidence status. These [changes in attention](psyche.md#self-observation-and-attention-in-05) apply even when the model never asks about its state.

| Local chat command                  | What it does                                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `/life`                             | Inspect sleep, the current routine and contact expectations.                                        |
| `/critic`                           | Show today’s review attempts, accepted assessments and token use.                                   |
| `/psyche`                           | Show the state that would guide the next private turn.                                              |
| `/feedback good` or `/feedback bad` | Rate the strategy used for the last delivered reply. Repeat with the opposite rating to correct it. |
| `/feedback clear`                   | Withdraw the last reply's rating and recompute its contribution.                                    |
| `/sleep`                            | Consolidate repeated feedback across domains and reduce fatigue from recent activity.               |

These commands run locally. No model call is needed. Set `FRIDAY_BEING_DOMAIN` to a stable activity name, such as `editing`, to learn separate preferences for that activity. The default is `general`. [Psyche](psyche.md) describes how evidence affects the next decision.

## Embed Being in a chat service

[Friday Chat](https://github.com/yamiyang/friday) uses the personal [client API](host.md#personal-client) from this package. It forwards the owner’s message and decisions, displays native events and stores transcripts. For a separate application that owns its own journal, use the lower-level hosted session API.

```ts
const session = createBeingSession(options, journal)
const result = await session.send(message, reviewAction, rememberedFacts)
```

See [hosted sessions](host.md#hosted-sessions) for the isolation, retention and budget contract.

## Install the terminal command

For the [npm preview](releasing.md), install either `friday-being@next` or `@kinyo/being@next` globally. Both provide the same command. To install the self-contained archive from source:

```sh
pnpm pack:cli
npm install -g --ignore-scripts ./dist/npm/kinyo-being.tgz
friday-being chat
friday-being run "What do you remember about my preferences?"
FRIDAY_BEING_NAME=Alice friday-being chat
```

The archive bundles the Friday Harness SDK. Friday is the default individual. Changing `FRIDAY_BEING_NAME` selects a different identity, memory space and allowance.

| Command                             | Purpose                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| `friday-being critic`               | Show the individual’s daily Critic counters offline                          |
| `friday-being psyche`               | Inspect the complete state and strategy scores offline                       |
| `friday-being sleep`                | Consolidate feedback locally and print the resulting state                   |
| `friday-being status`               | Show available tokens, pending work and held reservations offline            |
| `friday-being memory`               | Inspect the current directory without loading full records                   |
| `friday-being fund 8192`            | Add 8,192 output tokens when the local interactive allowance is finite       |
| `friday-being hold EVENT`           | Keep a stopped turn’s reserve and unblock the next turn                      |
| `friday-being reconcile EVENT USED` | Settle an interrupted turn with the event ID and verified total output usage |

Each new CLI individual starts with an unlimited interactive output allowance and zero maintenance allowance. Each turn reserves 614,400 output tokens for up to three hundred calls. This local guard excludes input costs and cannot cap the provider bill. The interactive balance persists as unlimited across launches; funding is a no-op unless a host configured a finite allowance.

If a request ends without reliable usage, the CLI keeps its full reservation under `held` and lets you send a new message without blocking. It never retries automatically. Once the gateway confirms the total output usage for that turn, use `reconcile` to settle it. If a crash or an older CLI left a `pending` event, confirm the original process has stopped before using `hold`.

Run `pnpm controls`, `pnpm test` and `pnpm mutate` to verify a checkout. Automated tests are offline and use synthetic models. See [verification](verification.md).

## Connect a subscription plan

```bash
friday-being plan login chatgpt
friday-being plan list
friday-being plan models chatgpt ACCOUNT_ID
friday-being plan use chatgpt ACCOUNT_ID MODEL_ID
```

Open the printed authorization URL on the same machine and grant the plan usage. `plan use` applies to the selected Being, which defaults to Friday. Set `FRIDAY_BEING_NAME` to configure another Being. The personal edition of Friday Chat uses the same local registrations and assignments. Use `plan login PROVIDER ACCOUNT_ID` to reconnect a saved registration, `plan clear` to restore the normal model for the current Being, or `plan disconnect PROVIDER ACCOUNT_ID` to remove the local account and all its assignments. Manage the underlying grant in [ChatGPT Settings](https://chatgpt.com/#settings).

Account providers are plugins. Each implements `PlanProvider` from `packages/being/src/plan.ts` and is listed by `builtinPlans`: the built-in `chatgpt` plugin handles OpenAI's Sign in with ChatGPT flow. Storage, per-Being selection, request budgets, the CLI and Chat settings only read the plugin's metadata and methods, so another provider is a new module plus one registry entry. Embedded hosts can pass their own providers to `openLocalPlans` or `openLibrary`.

Only direct conversations started by the owner can use the selected plan. Contact traffic, the Critic and background work use the default provider where available and never spend a selected plan. The default is resolved again for each turn, so changing it applies to the next message without restarting. Each provider plugin sets its own request budget: ChatGPT allows six requests per turn and 60 per registered account per UTC day across its Beings. The subscription's own usage limits still apply. Credentials are stored in the local private Being directory (`plans.sqlite`) separately from conversation and memory data.
