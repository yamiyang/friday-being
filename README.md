# Friday Being

**What should an agent remember when the conversation ends?**

Friday Being explores how a digital individual can carry memories, relationships and unfinished goals across many conversations. [Friday Agent](https://github.com/yamiyang/friday) handles each task. Being preserves the history that connects those tasks, even when the model or worker changes.

[Architecture](docs/architecture.md) · [Memory network](docs/memory.md) · [Lifecycle and budgets](docs/lifecycle.md) · [Learning and behavior](docs/psyche.md) · [Development standards](docs/development.md)

> **Design stage.** This repository contains the design and engineering standards. There is no package to install or service to start yet.

## A decision worth remembering

Alice sends a file update to a remote machine. The connection drops before the receipt arrives. Did the write happen?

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
