# Learning and behavior

[Friday Being](../README.md) / [Architecture](architecture.md) / Psyche

**Research question.** Can two individuals start with the same model, identity settings and initial drives, encounter different histories, and develop different ways of making the same decision?

Psyche links observed outcomes to future choices in the personal host. Terms such as _emotion_, _fatigue_ and _dreaming_ describe functions we can measure. They make no claim about subjective experience or consciousness.

## Self-observation and attention in 0.5

The host takes a snapshot at the start of a private interactive turn. The actor’s system message includes the same tool names across different moods. The host keeps the scores, computation rules, selected strategy and delivery history out of the actor’s prompt. The same snapshot controls introspection, recall and requested reasoning effort.

**Self-observation.** The model can call `introspect` with an empty object. The result is a fixed phrase for the immediate feeling. It contains no scores, identifiers, causal claims or instructions. Repeated calls in the same turn return the same impression. It travels through the ordinary tool channel. The next conversation pair retains the final answer only. Another individual, a team session, maintenance and the Critic cannot call this tool on the owner’s behalf.

Reading the snapshot is local. The next inference uses a step from the same three-call allowance. The model chooses whether to call the tool and how to express the result. A model may still speculate. Owner diagnostics remain available through `/psyche` and `friday-being psyche`. The isolated evaluator still receives the chosen strategy as input for attribution.

**Attention.** The following behaviors use the snapshot directly, including on turns with no introspection.

| Condition               | Observable behavior                                                                                                                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verification            | Reading a private note also checks visible private headers with the same case-insensitive label. Each different evidence status can contribute a reference and status in `otherRecords`. Opening another payload requires its own lookup. |
| Exploration             | A second private association hop can bring a distant label into the directory ahead of unrelated entries. Existing relevance scores take precedence.                                                                                      |

The same selection applies to reference lookup. A reference outside the current directory cannot open evidence. The private directory keeps its twelve-entry limit at every fatigue level.

## Emotion and reasoning

A version 3 decision freezes an affect vector and a reasoning effort for the whole turn. Older decisions remain readable. The following values describe an engineering policy. They are independent of the model's account of its feelings.

| Dimension | Range | Input |
| --- | --- | --- |
| Valence | −1 to 1 | Recent outcomes, social feedback, morning recovery and missed contact |
| Arousal | 0 to 1 | Prediction error and feedback salience, with a 12-minute half-life |
| Control | 0 to 1 | Baseline 0.5 adjusted by delivery reliability and the latest task rating |
| Relief | 0 to 1 | Recovery after an interruption |
| Disappointment | 0 to 1 | Observed absence relative to the established routine |

At equal positive valence, arousal of at least 0.55 and control of at least 0.6 signal excitement. Strong recovery takes precedence. Less activated positive states produce satisfaction. Negative valence with a missed routine can express disappointment. Near-neutral states remain calm.

Verification, control below 0.4 or valence below −0.2 requests high reasoning effort. A direct strategy with control of at least 0.7, valence above 0.2 and arousal of at least 0.4 requests low effort. Other cases request medium. These are initial tunable thresholds. The request stays within the same token and step limits. The Critic, team sessions and maintenance do not inherit it. A compatible provider may ignore a hint. The interface reports the requested level.

## Early dreams

At 0.6 fatigue the personal host can schedule a cooperative background job after a settled turn. It yields to the conversation and rechecks the current pressure inside a short SQLite transaction. Overlapping requests coalesce. The job consolidates finished experiences and rebuilds associations among up to 64 recent labels. An active turn retains its original associations. No model is called. A rollback leaves work eligible for a future turn.

Early dreams have their own timeline entries. They leave the sleep clock, wake state and morning credit unchanged. Hosts should await `drain()` before closing the database.

## Pleasure and adaptation in 0.4

`pleasure` maps the current valence to a 0–100 scale with 50 neutral. `signals.reward` exposes the most recent pulse. Repeated positive outcomes for the same strategy in the same domain have diminishing immediate impact. Exposure decays with a 12-hour half-life. The adaptation discount approaches 75%. Negative pulses, slow mood and preference learning retain their original weights.

An uninterrupted [rest](lifecycle.md#local-lifecycle-in-04) gives up to eight points of recovery with a three-hour half-life. An observed break in a learned routine can subtract up to twenty points. Both enter the valence used for strategy scoring. The private actor can request a qualitative impression without receiving contact timestamps or authority to send notices. These coefficients are engineering choices that can be tested against scripted histories.

## Automatic reviews

In 0.3 the personal CLI enables a separate Critic inference after selected private deliveries. A same-session, same-domain follow-up with a correction, praise, a question cue or at least 24 UTF-16 code units can trigger a review of the **preceding** answer. The cues are a Chinese and English heuristic for selecting candidates. A cue never sets a score. A change of view or an interrupted turn breaks the link. In the absence of such a candidate, a request and answer each at least 80 code units long can trigger a review of that exchange alone.

One handle runs at most one review at a time and skips new candidates while busy. Each target can have one reservation across processes and restarts. A prior explicit rating blocks review. The system skips duplicate targets, team turns and maintenance. A review is never retried. The next turn may arrive before a review changes the state.

### Evidence and influence

The Critic receives its own system instructions and one JSON object with strategy, request, answer and optional owner reaction. Text fields are limited to 384, 640 and 384 UTF-16 code units respectively. Excerpts can contain personal details. There is no direct access to memory, the actor's system prompt, tools, reasoning or prior history. The same model can still share the actor's biases. Model judgments are fallible and can be influenced by text in an exchange.

The host accepts only a six-field JSON object. Progress and social impact range from −1 to 1. Knowledge, surprise and confidence range from 0 to 1. Only strategy attribution with confidence at least 0.7 qualifies. External causes, uncertain attribution, invalid results and changes to the authorized memory view during inference cannot earn a rating.

Psyche halves the model confidence. Progress updates the chosen strategy, social impact affects mood, knowledge drives curiosity and surprise contributes to the response signal. One review changes a neutral preference by at most 0.2. The model has no authority to change grants or spending limits. Owner feedback, including a cleared rating, supersedes all automatic signals for that event. A previously accepted review remains counted in the usage statistics.

### Cost and lifecycle

A transaction reserves the UTF-8 byte count of both messages plus a 128-token framing margin and the 256-token output cap. This intentionally conservative local estimate is independent of the actor and maintenance balances. The host settles against reported input and output counts when available. Unknown usage, a crash or a timeout can consume the entire reservation. The default admission limit is 8,192 tokens and eight attempts per individual per UTC day. Provider tokenization and additional charges can differ.

The versioned `critic_v1` table retains the operation ID, reservation day, charged amount, status and accepted numeric signals. Transcript excerpts and model reasoning are never stored in that table. Ordinary chat proceeds while the separate request runs. On exit the CLI waits for outstanding work up to the remainder of its eight-second deadline. There is no resident worker.

## What ships in 0.2

A private interactive turn starts with a deterministic choice between three strategies. The host records all three scores, the selected strategy, the expected value and the rule version in the same transaction as the budget reservation. Deferred requests create no decision. For settled turns the outcome and charge commit together. An interruption can be observed while its charge remains unknown. A missing receipt after a crash supplies no outcome.

| Strategy | Effect on private retrieval when relevance scores tie    |
| -------- | -------------------------------------------------------- |
| Direct   | Preserve the ordinary order by revision.                 |
| Verify   | Surface unresolved entries first.                        |
| Explore  | Surface claims first, preserving their status as claims. |

The same choice applies to the directory and evidence lookup throughout the turn. Relevance still wins. The mounted team rule keeps its slot. Team and maintenance requests contribute no psychological observations. The current private policy is described in [self-observation and attention](#self-observation-and-attention-in-05).

### Read the signals

- A delivered reply supplies a small positive pulse. An interruption supplies a negative pulse. Recovery fades with time since the interruption. Delivery says nothing about factual accuracy. The reliability estimate starts at 0.9 and adapts to delivery outcomes independently of strategy ratings.
- Pulses and slower mood decay with respective half-lives of eight minutes and three hours. The newest event carries more weight than older turns. Positive, negative, recovery and near-neutral states are labeled satisfaction, frustration, relief and calm.
- A turn can contribute one information signal from its last private evidence lookup. Replay counts a current source once. Repeating a lookup adds no novelty. Superseded or forgotten revisions drop out. Unresolved records add to fatigue, and work fatigue decays with a 25-minute half-life.
- Cost is the settled share of the turn's reservation, or `null` while unresolved. Pressure increases below four full reservations. Pressure favors direct retrieval. Fatigue only schedules memory maintenance. They cannot authorize spending or alter an approval.
- The trusted owner can give a strategy a score of +1 or −1 with confidence in (0, 1]. A rating changes the domain estimate by `0.4 × confidence × (rating − estimate)`. Corrections replace the earlier contribution on replay. Clearing removes it. An ordinary message cannot grant an owner rating.

### Reproduce a choice

Use the [personal host](host.md) to open an individual. Pass a stable host-selected `domain` on a turn. Use `person.decision(event)` to inspect the recorded choice. After a completed private delivery, the following calls need no provider.

```ts
const revision = person.feedback(event, 0, 'bad', 0.8)
const learned = person.psyche('editing')
const control = person.psyche('editing', { learning: false, affect: false })
person.feedback(event, revision, 'clear')
person.sleep()
```

The controls turn off the corresponding contributions to ranking for that inspection. The underlying observations stay visible. Replaying the same revision and payload returns the original receipt. A conflicting or skipped revision fails.

Sleep marks completed turns as rested, clearing their workload contribution. A cross-domain tendency requires at least three units of confidence, at least two domains and an absolute signed mean of at least 0.75. Its influence is capped at 0.1. A correction removes the superseded contribution immediately and the new rating must pass through sleep before generalizing. Sleep uses local SQLite only and never deletes memories.

### Storage and limits

Two additive tables, `psyche_v1` and `feedback_v1`, share the private SQLite store and individual scope. They retain event IDs, hashed domain keys, numeric memory revisions, choices, outcomes, timestamps and feedback history. Keep identifiers opaque. Raw chat text, memory payloads and model reasoning stay out of these tables. Older installations start with a neutral history without reconstructing past conversations. State is replayed on demand, with work proportional to the individual's recorded history. The design targets a single local writer.

The rest of this document describes the wider design. Generative dreaming, sampling changes and collaborator selection remain future work. The current labels and coefficients are testable engineering choices.

## What changes, and when

| State              | Example                                                                | Update rule                                                                       |
| ------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Drive              | Curiosity, affiliation, achievement, autonomy or resource conservation | Start with inspectable priors. Track unmet needs over time.                       |
| Immediate response | Surprise, frustration or relief                                        | React to an observed event and decay over time.                                   |
| Mood               | A longer period of caution                                             | Aggregate recent responses with slower decay.                                     |
| Learned preference | Ask a particular collaborator about storage failures                   | Update from attributed outcomes in a relevant context.                            |
| Personality        | Consistent willingness to explore unfamiliar approaches                | Describe patterns across contexts and time. Require evidence before generalizing. |

The drive list is an experimental starting point. A user can supply identity details such as name, pronouns, gender or background. Never infer personality from those fields. Keep owner-defined identity separate from acquired habits.

Fatigue can grow with unresolved conflicts and unprocessed memories. Resource pressure can grow as available spend falls. Compute decay from elapsed time when state is read. Continuous model calls would consume the very resource this mechanism should conserve.

## Follow the evidence

1. **Before acting**, record the situation, chosen action, expected outcome and alternatives considered in a compact decision record. Avoid storing private reasoning.
2. **After acting**, link the result to its source operation. An unresolved result stays unknown. A later correction is a new observation.
3. **Appraise the event.** Rules extract verifiable signals first. An optional evaluator can interpret ambiguous interactions. It proposes evidence, attribution and confidence. It has no authority to execute actions or change its own reward.
4. **Update separate values.** Track progress, information gained, social consequences, autonomy and resource cost independently. A failed experiment can be informative and expensive at the same time.
5. **Apply a bounded change.** For each dimension, adjust the expected value toward the observed value in proportion to attribution, confidence and a learning rate. Record the previous value, evidence ID and rule version so a duplicate or revised outcome can be handled correctly.
6. **Consolidate cautiously.** During sleep, look for recurring patterns across independent situations, test contrary evidence and limit generalization. Keep earlier experiences available under the retention policy.

A small prediction error can accompany a consistently valuable outcome. Preserve expected value separately from surprise. Receiving another copy of the same claim does not count as independent confirmation.

## Three outcomes of the same action

Alice expects a new file update strategy to work. The visible symptom in each case is an error.

| Later evidence                                  | Immediate effect               | What should change over time                                                          |
| ----------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------- |
| The receipt was delayed and the write succeeded | Uncertainty followed by relief | Check receipts earlier. Preserve the assessment of the write strategy.                |
| A service outage prevented execution            | Frustration                    | Revise expectations about service availability. Withhold judgment about the strategy. |
| The strategy produced invalid output            | Disappointment                 | Lower confidence in that strategy for similar inputs. Preserve the counterexample.    |

A mistaken attribution can produce a lasting bias. A later verified correction must invalidate the original learning contribution and recompute affected preferences from the remaining eligible evidence.

## How experience changes a choice

Psyche may change which permitted goals receive attention, which memories surface, how much uncertainty an individual tolerates and which collaborator it consults. An individual that succeeds repeatedly might overgeneralize and become overconfident. Measure that behavior and make it possible to learn from a later mistake.

Keep room for disconfirming memories. Emotional importance may increase retrieval without making a statement more trustworthy. Optional provider sampling controls can affect exploration. A higher temperature alone does not establish a particular emotion. Model-specific activation experiments remain outside the first milestones.

A preference may influence the proposal to try a novel migration. The host still controls approval, credentials, workspace access, disclosure and spend. A Being cannot reward itself for changing the rules, pressure an owner to raise a cap or turn a peer's praise into permission.

## Experiment design

Give two individuals the same scripted candidates, controls and initial priors. Vary only the observed history. Include an outage control group, repeated success, a mistake, delayed evidence and a later correction. Advance a virtual clock and repeat the same choice in both a familiar and an unfamiliar domain.

Measure action rankings, evidence selection, calibration against outcomes, recovery after correction and tokens spent. Repeat with preference updates disabled, then with short-term mood disabled. If identical state and evidence produce different rankings under deterministic replay, investigate the implementation before interpreting the behavior.

Scripted experiments establish whether the mechanism causes the intended change. They cannot establish the quality of a real model or the presence of feelings. A useful result includes failures, especially when a learned bias persists after its supporting evidence disappears.
