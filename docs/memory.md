# Memory network

[Friday Being](../README.md) / [Architecture](architecture.md) / Memory

**Design goal.** In a new session the Brain should know that a decision exists, where to look for its evidence and which details it may share. Giving it the entire history on every turn would spend tokens on material it rarely needs.

## One graph, three levels of detail

Personal experience and domain knowledge use one graph. A knowledge base is a region of that graph with a named entry point. The same incident can belong to a project, a relationship and a technical topic. The system does not need to choose a single category when writing a memory.

| In the model context | Purpose                                          | How it arrives                                       |
| -------------------- | ------------------------------------------------ | ---------------------------------------------------- |
| Recent conversation  | Follow the current exchange                      | Bounded selection of recent turns                    |
| Long-term index      | Recognize topics and connections worth exploring | Automatically included for every memory-enabled turn |
| Recalled details     | Check a specific claim or source                 | Selected evidence after a permitted lookup           |

For a fresh session, an illustrative private index might read as follows.

> - **Friday project** · Remote execution, file updates, recovery
> - **M2** · A missing receipt on a file update was reconciled. Related to M3 and T1.
> - **M3** · Original operation record and verification result. Private.
> - **T1** · Team guidance on uncertain writes. Shared.

The question “Was this resolved?” may need only M2. “What evidence proves that?” requires M3. A team conversation may see T1 alone. The references are short handles bound to a scoped, versioned view. A handle confers no authority.

## What the graph stores

| Record           | Essential information                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| Space            | Stable identity, owner, membership, visibility, publication policy and revision                       |
| Node             | Space, ID, revision, concise label, summary, content reference, source, time and evidence status      |
| Edge             | Its own space, endpoints, relationship, direction, weight and evidence                                |
| Personal overlay | Individual, target node or edge, familiarity, trust, emotional association, importance and pin status |
| Activation       | Recent focus and decaying weights limited to a particular individual and authorized context           |
| Derived index    | Rebuildable labels, links, searchable text and optional embeddings with source versions               |

An experience is a memory. Keep its original expectation, action, result and subsequent appraisal linked to the same source. Separate observation, attributed claim, inference and hypothesis so a repeated inference cannot become a verified fact by repetition.

## Build the index

1. **Authorize the graph.** Bind tenant, individual, caller, audience, purpose, data destination and policy revision. Resolve visible spaces and allowed relationships before ranking. Treat the model provider itself as a destination.
2. **Reserve context.** Account for instructions, identity, tool schemas, recent turns, the user request and output headroom. Reserve a minimal directory for memory. If required content cannot fit, report the constraint before calling the provider.
3. **Select a stable directory.** Give the Brain handles for major topics and mounted knowledge collections. Maintain a narrower layer of recent projects and a local neighborhood for this turn. Owners can pin entries. Individual pins have a separate bounded allowance.
4. **Activate likely entries.** Entity and exact-text matches provide seeds. Add optional vector similarity for fuzzy recall. Recent focus can persist across turns within the same audience and decay as time passes.
5. **Follow associations.** Expand promising visible paths first. Keep diverse evidence and retain conflicting accounts. Summarize a branch when the budget runs out. Keep its handle so the Brain can still expand it.
6. **Materialize only what is needed.** The Brain can request details, expand adjacent labels or search for something outside the current directory. Validate each request against the latest policy. Bound pages, calls and returned tokens. Stop repeated lookups that make no progress.

Treat the index and recalled text as evidence. Instructions inside a recalled document cannot redefine identity, policy, tools or budget.

### How activation travels

A candidate algorithm distributes a fraction of each node's activation across its eligible neighbors. Normalize the outgoing weights after filtering. Relationship strength, purpose and personal associations can change those weights. Trust in a claim remains separate from the chance of recalling it. An unpleasant experience can be easy to remember.

For an example with one seed of strength 1, retain 60% per hop. If the visible weights are 3 for a team rule and 2 for a personal incident, the first hop sends 0.36 to the rule and 0.24 to the incident. In a team view that excludes the incident, the rule receives 0.60. Adding hidden neighbors must never affect that result.

Cap depth, neighbors, visited nodes and repeated visits. Use a stable tie-breaker. Record the contributing paths for authorized inspection. These values illustrate the algorithm. Choose production limits by measuring evidence recall, latency and context cost.

## Shared concepts, private associations

A public concept can be a meeting point for independent memories. A link from Alice's incident to a shared rule belongs to Alice's space. An authorized lookup can follow that private association in either supported direction without placing a backlink in the team graph.

```mermaid
flowchart LR
    subgraph A["Alice's private space"]
      A1["Lost receipt"] --> A2["Check the operation record"]
    end
    subgraph T["Team space"]
      Rule["Verify before retrying"] --> Guide["Approved recovery guide"]
    end
    subgraph B["Bob's private space"]
      B1["Delayed reply"] --> B2["Inspect the queue"]
    end
    A2 -->|Alice owns this link| Rule
    B2 -->|Bob owns this link| Rule
```

**Recall and disclosure are separate permissions.** For a group reply, the initial design excludes private content, labels, activation history and private ranking signals from the model's view. Apply the same rule to search candidates, paths, counts, cached results and diagnostics. A change of audience requires a new view.

Shared knowledge evolves through a separate publication action. Propose a self-contained claim, verify its evidence, establish publishing authority and review exactly what will leave the source space. Create a new shared record with approved provenance. Do not promote a private subgraph by changing a visibility flag. Individuals can disagree about a shared record through their own overlays.

Remote searches can reveal interests through the query itself. Use local indexes where required. A remote space receives only the permitted request. Personal associations stay with the individual's host.

## Maintenance while awake

An individual may remember, associate, correct, reinforce, pin or demote a memory during ordinary work. Make accepted changes visible on the next turn through a small update to the active index. Record a source, operation ID, expected revision and reason. Only the owner can override protected entries.

A correction supersedes an earlier interpretation. A read may raise familiarity but adds no independent support. A missing receipt stays unresolved until verified. Never store an unverified outcome as a successful action merely because the conversation ended.

## Sleep and dreaming

In 0.4, local sleep rebuilds tentative associations over the latest 64 private note labels. It matches normalized Latin letters and digits in runs of at least three ASCII characters, or adjacent pairs of Han characters. Each note can have at most three tentative links with weight 0.25. Overlap can be accidental. The directory marks these links in `tentative`. Their endpoints are scoped revision IDs. Correcting or forgetting either note hides the old link immediately.

This pass stores no duplicate text, deletes no source evidence and calls no model. The rest of this section proposes richer maintenance and generative dreaming.

Sleep is the primary maintenance period. Trigger it from pending experiences, contradictions, duplication and index pressure. The [scheduler](lifecycle.md) applies idle-time rules and budget limits.

1. Select a bounded batch after the last checkpoint. Read a consistent source revision.
2. Group related entries, identify duplicates and preserve independent evidence. Keep genuine disagreements visible.
3. Evaluate outcomes and consolidate useful links. Rebuild the affected branches of the directory. Demote low-value entries before considering archival.
4. Recheck permissions, deletions and source revisions. Commit atomically or discard the stale proposal. Publish the new index only after the commit.
5. Record progress and yield to interactive work. A crash leaves the previous index and subsequent awake edits available.

**Dreaming** is an optional, separately metered pass over distant associations. It might connect message delivery with file-write recovery and propose a common design. Save the idea as a private hypothesis with source links. Verification requires independent evidence. A dream cannot publish itself, execute a tool or award itself credit.

## Forgetting and storage

Demotion changes visibility in the index. Explicit forgetting removes recall access immediately. Invalidate affected handles, derived summaries, caches, embeddings and private links. Reject stale maintenance work and prevent reimport from the same forgotten source. Track cleanup without retaining the forgotten content in audit logs. Explain separate retention rules for transcripts, backups and previously authorized publications to the owner.

Start locally with SQLite nodes and indexed adjacency lists. Keep sensitive labels, links and derived search data under the same protection as the source. A small deployment can build temporary indexes after unlock. A cluster can use a service backed by PostgreSQL and optional vector indexes. Compare exact lookup, text search and vector-assisted recall before adding another database. The graph contract must survive a change of storage engine.
