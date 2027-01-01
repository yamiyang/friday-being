# Personal runtime

One local process owns personal turns for the CLI and Friday Chat. It starts on demand on macOS and Linux. The process keeps running after a terminal exits or the Chat server restarts. Installation alone starts nothing.

## Follow a turn across clients

1. Send a message in personal Chat. Close the tab or restart the Chat server.
2. Run `friday-being turns` in the same OS account. Set `FRIDAY_BEING_NAME` to select an individual other than Friday. The command returns the latest 50 turns for that individual.
3. Use the exact session and turn IDs from the listing with `friday-being inspect SESSION ID`. Reopen the original conversation in Chat to follow the turn or read its outcome.
4. To stop work explicitly, run `friday-being cancel SESSION ID` or press Stop in Chat. Check the receipts before repeating any operation.

Run `friday-being serve` to host the service in the foreground. A competing writer cannot take ownership of the same journal. Use `friday-being shutdown` when idle before upgrading or changing the service environment. A busy service refuses shutdown. The older `start` and `stop` commands control the standalone foreground clock. Avoid running a second clock for the same individual.

## Execution and recovery

Friday Harness handles rejected provider requests within one inference deadline. Being admits one owner turn per individual. A competing submission gets `BUSY`. Different individuals can work concurrently. Approval and cancellation remain available while a turn waits.

Being persists acceptance before acknowledging the request. The key combines the local individual, session and request ID. A matching retransmission attaches to the existing work. A change to the input, workspace, execution mode or model destination under that key causes a conflict. Listening never dispatches a tool. Live replay retains up to 2,048 events per turn and caches the last 16 completed streams. The journal records each provider dispatch before sending it, including any background review in that turn. Each attempt has its own ID. An HTTP status records received headers only. A null status means the runtime has no evidence of a response. Neither status establishes the provider charge. The journal retains the final outcome and tool receipt states across process restarts.

| State after restart | Next action |
| --- | --- |
| A final reply exists | Read the stored reply |
| Interrupted with no outstanding dispatch | Inspect any completed steps and decide whether to send a new message |
| `NEEDS_RECONCILIATION` | Verify the actual destination before deciding what to do |

For an uncertain operation, document the observed result with `friday-being resolve SESSION ID "verified result"`. This records a note without running the operation. Provider accounting remains separate. Use `friday-being reconcile EVENT USED` for a verified token debit. A local receipt cannot guarantee exactly-once effects on another system.

## Trust and storage

The OS account is the security boundary. Every local process with access to this socket has owner privileges. Never expose the socket over a network or share the data directory between tenants. Chat still pairs browsers and scopes transcripts. The existing personal identity key remains the local owner and exact Being name. Changing that name selects another individual.

The directory `~/.friday/being` is owner-only. The local socket `r.sock` and journal `runtime.sqlite` use mode 0600. Replies and receipt metadata in the journal are readable by the account. Protect backups as private data. The runtime keeps credentials in memory for connected providers. It stores a request fingerprint rather than the API key in the journal.

The trusted launcher supplies the working directory, provider and Body mode for each submission. The resident host and the client can each restrict workspace access and cap Critic spending. Set `FRIDAY_BEING_CRITIC_TOKENS=0` to disable reviews. The initial service environment governs other defaults including time zone and context size. The one-minute clock checks idle individuals without model calls.

## Background encrypted messaging

After the owner pairs Chat and brings an individual online, the desktop client hands the unlocked Being connection to the personal runtime. The runtime loads a channel adapter from the installed Friday Chat package. It can run a loopback relay or use an explicitly configured shared relay. A channel uses the native Being contact policy, model, execution lane and Body approvals. The adapter handles encryption and delivery. The browser keeps its own signing key.

Closing a tab, exiting Chat or ending a terminal session leaves the individual online. New messages can incur model charges. Use the contacts panel to disconnect one individual, or run `friday-being shutdown` when idle to close the local runtime. The runtime keeps unlocked provider and channel credentials in memory. After it stops, open the paired Chat profile to unlock channels again. No private key is written to the runtime journal.

The plugin loads from the companion distribution beside the bundled worker or a sibling global installation of `fridai-chat`. Install both CLIs under the same Node prefix. Restart an older runtime before using a new plugin. The embedded client remains available for hosts with their own channel lifecycle.
