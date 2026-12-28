---
name: Run outcome
description: Maps a finished run's outcome label onto the 0–1 scale Arkrouter already counts. Success scores 1 before rework and findings. Failure, cancellation and interruption score 0.
scopeMode: task
labels:
  - value: success
    score: 1
    description: The run finished as a success. Counted reward may still fall for rework or findings, and never below 0.2.
  - value: failure
    score: 0
    description: The run failed. Counted reward is 0.
  - value: cancellation
    score: 0
    description: The run was cancelled. Counted reward is 0.
  - value: interruption
    score: 0
    description: The run was interrupted. Counted reward is 0.
passingScore: 1
samplingRate: 100
x-arkrouter:
  kind: outcome
  scale: automatic-outcome
  shadow: counterfactual-route
  it:
    name: Esito della corsa
    description: Associa l'etichetta di un esito alla scala 0–1 che Arkrouter conta già. Success vale 1 prima di rifacimenti e rilievi. Failure, cancellation e interruption valgono 0.
---

This scorer does not call a model. Arkrouter already knows the outcome.

The label score is the automatic part of today's scale: success starts at 1, and failure, cancellation and interruption start at 0. A success that needed rework or true findings still counts as 1 minus those penalties, and never below 0.2. That formula stays where rewards are counted. This file does not replace it.

A numeric reward, including a reviewer scorecard, is not a label. It is kept as the number already stored.

Shadow mode is a second route computed and not used. It is not a label on this scorer.

`samplingRate` is recorded for the file. Arkrouter does not drop outcomes by sampling them, because that would change how outcomes are counted.
