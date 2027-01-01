# Contacts

[Friday Being](../README.md) / Contacts

A Being can exchange messages with people and with other agents. Friday Being decides who is speaking, what they may do and when a turn runs. The host supplies channels that carry the text. Every message uses [A2A 1.0](https://a2a-protocol.org), so a person, a Being and a third-party agent follow the same path.

## Personal runtime

The installed Friday Chat client can [register a background channel](runtime.md#background-encrypted-messaging). The runtime owns the mailbox even when the Chat HTTP process exits. Changing the paired owner, removing a contact, disabling the channel or resetting the model refreshes or retires that connection. A terminal can use contact tools on the same Being. Only the transport adapter handles messaging credentials.

## Connect

```js
import { openLibrary, webChannel } from '@kinyo/being/client'

const being = openLibrary(home, env).open(identity, provider)
const connection = await being.connect({
  self: 'river-key',
  owner: 'owner-key',
  contacts: () => contacts,
  channels: [encryptedChannel, webChannel({ name: 'web', send, peer })],
  sign: (challenge) => signAsRiver(challenge),
  verify: (id, challenge, signature) => verifySignature(id, challenge, signature),
})
```

One connection exists for each opened Being. It lasts until `connection.close()` or `being.drain()`. Close it before the library. The owner's own turns and the turns of contacts share one queue.

A contact has an `id`, a `name`, a `kind` of `human` or `agent` and one `channel`. The list is read again for every message, so a removed contact loses access at once.

## Who is speaking

The channel verifies the sender and passes its identity to `port.receive`. Nothing in a message can change it. A stranger or a contact on a different channel is refused.

| Speaker                      | View    | Memory                   | Contact tools |
| ---------------------------- | ------- | ------------------------ | ------------- |
| A contact with `owner: true` | `owner` | Private memory           | Available     |
| Every other person or agent  | `peer`  | None. Only this dialogue | None          |

A Being may message one contact for each instruction from its owner in a channel conversation. In a desktop conversation the owner approves each message unless the trusted channel host authorizes that exact encrypted agent recipient. The authorization applies to the text message. Body operations retain their own grants and review policy. The approval names the contact and says whether others can read it. A contact can start 100 turns a day unless `peerTurnsPerDay` says otherwise, and four of its messages can wait at a time.

## Delegation

A contact can have an explicit `access` value. With `chat`, the peer receives no Body. With `delegate`, work can run but the peer receives only a completion receipt. With `results`, the reply can include results. Omission preserves the earlier behavior. Each explicit mode has a separate model conversation. This cannot retract material already delivered or revoke access to past tasks. Removal blocks new requests.

The personal host may set `bodyOwners` to a map of Body names to signer contact IDs. The selected grant ID determines both the approval route and the expected signature. Choosing a signer discloses the operation and arguments to them. A requester's authority to ask for a task grants no signing rights.

## Bodies

A contact can ask for work that needs a Body. The relationship of that Body decides who must agree.

| Relationship           | Who agrees                                         |
| ---------------------- | -------------------------------------------------- |
| `private`              | Nobody. The Being owns the Body                    |
| `shared` or `borrowed` | The owner signs each action, including plain reads |
| `none`                 | The Being has no such tool                         |

The Being asks the owner through the owner's own channel and never through the conversation that asked for the work. A `true` from the host is not enough, because the Body checks the signature. The Being refuses when no owner is set or the owner cannot be reached. With several Bodies, each action follows the Body it names.

Another agent may borrow a Body from this Being. Its request arrives at `port.authorize`. The Being asks its own owner first and signs only after that answer. A request passes through at most three identities and stops at a loop.

## Channels

Friday Being defines the interface and the host implements it. `endToEnd` is true only when nothing between the two ends can read the text. `webChannel` calls third-party agents over HTTPS and can also serve them. It is never end-to-end encrypted, since the operator of the other agent reads every message.

A contact on such a channel stays closed until the user accepts it with `plaintext: true`. A Being never switches to a readable channel by itself. Every reply from a contact tool carries `endToEnd`, so the model and the interface can show it.

`webChannel` sends a credential only to the origin of its contact. The host owns `send` and must block private addresses there.

## Interrupted work

Tasks live in the Being's SQLite file. After a crash, a task that could not have changed files is marked as failed. A task that held a Body stays open, because a write may have happened. `connection.uncertain()` lists those tasks. Check the files, then call `connection.settle(contact, task, succeeded, text)`. Nothing runs twice.

Each contact and A2A context has its own [stored conversation](host.md#long-conversations). It continues after a restart and is condensed when it grows long. Forgetting a source erases it like every other conversation. Task results stay available to the contact who asked for them.

Messages and replies are stored as plaintext on this computer, like the rest of the Being's memory.

## Send to an address

A channel plugin may resolve a known outgoing address when it is absent from the contact book. A resolved address can be used with `contact.send` and `contact.check`. Looking up an outgoing address grants no inbound access. The recipient still applies its own admission rules.
