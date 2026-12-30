# Learning and behavior

[Friday Being](../README.md) / [Architecture](architecture.md) / Psyche

**Research question.** Can two individuals start with the same model, identity settings and initial drives, encounter different histories, and develop different ways of making the same decision?

Psyche is the proposed component that links observed outcomes to future choices. Terms such as _emotion_, _fatigue_ and _dreaming_ describe functions we can measure. They make no claim about subjective experience or consciousness.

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
