------------------------- MODULE V04WindowLifecycle -------------------------
EXTENDS Naturals, TLC

CONSTANTS NULL

Workers == {"wk1", "wk2", "wk3"}
RetainedKinds == {"none", "agy_retained", "user_kept_open"}
Ownerships == {"owned", "borrowed", "unowned"}
LivenessStates == {"alive", "exited", "unverifiable", "settled_live"}
ReleaseModes == {"ok", "refuse_retained", "wrong_dispatch", "gone_ended", "gone_live"}

VARIABLES
  w1IdentityMatch,
  w1Ownership,
  w1Owner,
  w1Origin,
  w1PriorOwner,
  w1HandedOn,
  w1FollowUpValid,
  w1RetainedKind,
  w1Liveness,
  w1Window,
  w1Status,
  w1Worker,
  w1Attempt,
  w1LockHeld,
  releaseMode,
  proofState,
  releaseDone,
  stopSucceeded,
  autoReleaseCalled,
  w2LockHeld,
  w2Status

vars == <<
  w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn, w1FollowUpValid,
  w1RetainedKind, w1Liveness, w1Window,
  w1Status, w1Worker, w1Attempt, w1LockHeld, releaseMode,
  proofState, releaseDone, stopSucceeded, autoReleaseCalled,
  w2LockHeld, w2Status
>>

TypeOK ==
  /\ w1IdentityMatch \in BOOLEAN
  /\ w1Ownership \in Ownerships
  /\ w1Owner \in Workers
  /\ w1Origin \in {"wk1", "wk2"}
  /\ w1PriorOwner \in {NULL, "wk1"}
  /\ w1HandedOn \in BOOLEAN
  /\ w1FollowUpValid \in BOOLEAN
  /\ w1RetainedKind \in RetainedKinds
  /\ w1Liveness \in LivenessStates
  /\ w1Window \in {"open", "retained", "released", "unknown"}
  /\ w1Status \in {"running", "failed", "cancelled", "unknown", "accepted"}
  /\ w1Worker \in {"wk1", "wk2"}
  /\ w1Attempt \in 1..2
  /\ w1LockHeld \in BOOLEAN
  /\ releaseMode \in ReleaseModes
  /\ proofState \in {"none", "unproven", "ended", "releasable_retained"}
  /\ releaseDone \in BOOLEAN
  /\ stopSucceeded \in BOOLEAN
  /\ autoReleaseCalled \in BOOLEAN
  /\ w2LockHeld \in BOOLEAN
  /\ w2Status \in {"pending", "running", "accepted"}

Init ==
  /\ w1IdentityMatch \in BOOLEAN
  /\ w1Ownership \in Ownerships
  /\ w1RetainedKind \in RetainedKinds
  /\ w1Liveness \in LivenessStates
  /\ w1Window = IF w1RetainedKind = "none" THEN "open" ELSE "retained"
  /\ w1Status \in {"running", "failed"}
  /\ w1Worker \in {"wk1", "wk2"}
  /\ w1Attempt = IF w1Worker = "wk1" THEN 1 ELSE 2
  /\ w1Owner = w1Worker
  /\ w1Origin = w1Worker
  /\ w1PriorOwner = NULL
  /\ w1HandedOn = FALSE
  /\ w1FollowUpValid = TRUE
  /\ w1LockHeld = TRUE
  /\ releaseMode \in ReleaseModes
  /\ proofState = "none"
  /\ releaseDone = FALSE
  /\ stopSucceeded = FALSE
  /\ autoReleaseCalled = FALSE
  /\ w2LockHeld = FALSE
  /\ w2Status = "pending"

\* Check mirrors src/coordinator/window.js: isWorkerProvenEnded
IsProvenEnded ==
  /\ w1IdentityMatch
  /\ w1Ownership = "owned"
  /\ w1RetainedKind = "none"
  /\ w1Window \notin {"retained"}
  /\ w1Liveness = "exited"

\* Check mirrors src/orca/client.js + src/coordinator/window.js + src/coordinator/run.js follow_up chain checks
FollowUpChainOk ==
  /\ w1Status = "accepted"
  /\ w1FollowUpValid
  /\ w1Owner = w1Worker
  /\ ~w1HandedOn
  /\ w1Origin = w1PriorOwner
  /\ w1Origin # w1Worker
  /\ w1PriorOwner # w1Worker
  /\ w1Attempt = 2

\* Check mirrors src/coordinator/window.js: canReleaseRetainedWorker + canReleaseAcceptedSettledRetainedWorker
CanAutoReleaseRetained ==
  /\ w1IdentityMatch
  /\ w1Ownership = "owned"
  /\ w1Owner = w1Worker
  /\ ~w1HandedOn
  /\ w1RetainedKind = "agy_retained"
  /\ w1Window = "retained"
  /\ (w1PriorOwner = NULL \/ FollowUpChainOk)
  /\ (w1Liveness = "exited" \/ (w1Status = "accepted" /\ w1Liveness = "settled_live"))
  /\ w1Status \in {"failed", "accepted"}

\* Check mirrors src/coordinator/window.js: canStopWorker + src/coordinator/run.js: canAllowAutoKeptOpenForStop
CanStop ==
  /\ w1IdentityMatch
  /\ w1Ownership = "owned"
  /\ w1Owner = w1Worker
  /\ (w1PriorOwner = NULL \/ w1FollowUpValid)
  /\ w1RetainedKind # "user_kept_open"
  /\ w1Window = (IF w1RetainedKind = "none" THEN "open" ELSE "retained")
  /\ w1Liveness = "alive"
  /\ w1Status = "running"

\* Gate repair follow_up reuses retained root terminal and transfers ownership wk1 -> wk2
FollowUpTransfer ==
  /\ w1Worker = "wk1"
  /\ w1Attempt = 1
  /\ w1Status = "running"
  /\ w1LockHeld
  /\ w1RetainedKind \in {"agy_retained", "user_kept_open"}
  /\ w1Window = "retained"
  /\ w1PriorOwner = NULL
  /\ proofState = "none"
  /\ w1Worker' = "wk2"
  /\ w1Attempt' = 2
  /\ w1Origin' = "wk1"
  /\ w1PriorOwner' = "wk1"
  /\ \E chainOk \in BOOLEAN, handedOn \in BOOLEAN, newOwner \in {"wk2", "wk1", "wk3"} :
       /\ w1FollowUpValid' = chainOk
       /\ w1HandedOn' = handedOn
       /\ w1Owner' = newOwner
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1RetainedKind, w1Liveness, w1Window,
                 w1Status, w1LockHeld, releaseMode, proofState, releaseDone,
                 stopSucceeded, autoReleaseCalled, w2LockHeld, w2Status>>

\* Worker exits while running or failed (alive -> exited)
WorkerExit ==
  /\ w1Liveness = "alive"
  /\ w1LockHeld
  /\ proofState = "none"
  /\ w1Liveness' = "exited"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Window, w1Status, w1Worker,
                 w1Attempt, w1LockHeld, releaseMode, proofState, releaseDone, stopSucceeded,
                 autoReleaseCalled, w2LockHeld, w2Status>>

WorkerDoneAccept ==
  /\ w1Status = "running"
  /\ w1Status' = "accepted"
  /\ w1LockHeld' = FALSE
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window,
                 w1Worker, w1Attempt, releaseMode, proofState, releaseDone, stopSucceeded,
                 autoReleaseCalled, w2LockHeld, w2Status>>

\* worker_done fails: step transitions running -> failed (keeps lock until proof/release)
WorkerDoneFail ==
  /\ w1Status = "running"
  /\ w1Status' = "failed"
  /\ proofState' = "none"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window, w1Worker,
                 w1Attempt, w1LockHeld, releaseMode, releaseDone, stopSucceeded,
                 autoReleaseCalled, w2LockHeld, w2Status>>

\* Async boundary 1: stop request on running w1 (stop vs worker_done race)
StopProven ==
  /\ CanStop
  /\ w1LockHeld
  /\ w1Status' = "cancelled"
  /\ w1Liveness' = "exited"
  /\ w1Window' = "released"
  /\ stopSucceeded' = TRUE
  /\ w1LockHeld' = FALSE
  /\ proofState' = "none"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Worker, w1Attempt,
                 releaseMode, releaseDone, autoReleaseCalled, w2LockHeld, w2Status>>

StopUnproven ==
  /\ w1Status = "running"
  /\ w1LockHeld
  /\ ~CanStop
  /\ w1Status' = "unknown"
  /\ proofState' = "unproven"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window, w1Worker,
                 w1Attempt, w1LockHeld, releaseMode, releaseDone, stopSucceeded,
                 autoReleaseCalled, w2LockHeld, w2Status>>

\* Async boundary 2: proveWorkerEnded(orca, writer, runId, { allowReleaseRetained })
ProveFailedOrReclaim ==
  /\ ((w1Status = "failed" /\ w1LockHeld) \/ (w1Status = "accepted" /\ ~w1LockHeld))
  /\ proofState = "none"
  /\ proofState' =
       IF IsProvenEnded THEN "ended"
       ELSE IF CanAutoReleaseRetained THEN "releasable_retained"
       ELSE "unproven"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window, w1Status,
                 w1Worker, w1Attempt, w1LockHeld, releaseMode, releaseDone, stopSucceeded,
                 autoReleaseCalled, w2LockHeld, w2Status>>

\* Async boundary 3: releaseRetainedWorker (only if proofState = "releasable_retained")
ReleaseRetained ==
  /\ proofState = "releasable_retained"
  /\ (w1LockHeld \/ w1Status = "accepted")
  /\ ~releaseDone
  /\ autoReleaseCalled' = TRUE
  /\ IF releaseMode = "ok"
     THEN
       /\ w1Window' = "released"
       /\ releaseDone' = TRUE
     ELSE IF releaseMode = "gone_ended"
     THEN
       \* worker-release threw dispatch_gone, recheck proveWorkerEnded confirmed released
       /\ w1Window' = "released"
       /\ releaseDone' = TRUE
     ELSE IF releaseMode = "gone_live"
     THEN
       \* worker-release threw dispatch_gone, recheck did not prove ended -> fail closed
       /\ proofState' = "unproven"
       /\ UNCHANGED <<w1Window, releaseDone>>
     ELSE
       \* refuse_retained or wrong_dispatch -> fail closed
       /\ proofState' = "unproven"
       /\ UNCHANGED <<w1Window, releaseDone>>
  /\ IF releaseMode \in {"ok", "gone_ended"}
     THEN UNCHANGED proofState
     ELSE TRUE
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Status, w1Worker,
                 w1Attempt, w1LockHeld, releaseMode, stopSucceeded, w2LockHeld, w2Status>>

\* Async boundary 4: writeLocks.release after proof/required release succeeds
UnlockW1 ==
  /\ w1LockHeld
  /\ \/ proofState = "ended"
     \/ (proofState = "releasable_retained" /\ releaseDone)
  /\ w1LockHeld' = FALSE
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window, w1Status,
                 w1Worker, w1Attempt, releaseMode, proofState, releaseDone, stopSucceeded,
                 autoReleaseCalled, w2LockHeld, w2Status>>

\* Waiting next writer (w2) acquires once w1 releases lock
W2Acquire ==
  /\ ~w1LockHeld
  /\ ~w2LockHeld
  /\ w2Status = "pending"
  /\ w2LockHeld' = TRUE
  /\ w2Status' = "running"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window, w1Status,
                 w1Worker, w1Attempt, w1LockHeld, releaseMode, proofState, releaseDone,
                 stopSucceeded, autoReleaseCalled>>

W2Finish ==
  /\ w2LockHeld
  /\ w2Status = "running"
  /\ w2LockHeld' = FALSE
  /\ w2Status' = "accepted"
  /\ UNCHANGED <<w1IdentityMatch, w1Ownership, w1Owner, w1Origin, w1PriorOwner, w1HandedOn,
                 w1FollowUpValid, w1RetainedKind, w1Liveness, w1Window, w1Status,
                 w1Worker, w1Attempt, w1LockHeld, releaseMode, proofState, releaseDone,
                 stopSucceeded, autoReleaseCalled>>

\* Clean terminal states (either w2 completed, or w1 safely failed closed)
Terminated ==
  /\ \/ w2Status = "accepted"
     \/ (w1LockHeld /\ (proofState = "unproven" \/ w1Status = "unknown"))
  /\ UNCHANGED vars

Next ==
  \/ FollowUpTransfer
  \/ WorkerExit
  \/ WorkerDoneFail
  \/ WorkerDoneAccept
  \/ StopProven
  \/ StopUnproven
  \/ ProveFailedOrReclaim
  \/ ReleaseRetained
  \/ UnlockW1
  \/ W2Acquire
  \/ W2Finish
  \/ Terminated

Fairness ==
  /\ WF_vars(ProveFailedOrReclaim)
  /\ WF_vars(ReleaseRetained)
  /\ WF_vars(UnlockW1)
  /\ WF_vars(W2Acquire)
  /\ WF_vars(W2Finish)

Spec == Init /\ [][Next]_vars /\ Fairness

\* Safety Invariants (V04.1 - V04.5)
V04_1_IdentityMatch ==
  (~w1IdentityMatch) =>
    (proofState \in {"none", "unproven"} /\ ~autoReleaseCalled /\ ~stopSucceeded)

V04_2_LiveOrUncertainNeverProvenEnded ==
  /\ ((w1Liveness \in {"alive", "unverifiable", "settled_live"}) => (proofState # "ended"))
  /\ (autoReleaseCalled => (w1Liveness = "exited" \/ (w1Status = "accepted" /\ w1Liveness = "settled_live")))

V04_3_NoBorrowedOrUnownedAutoRelease ==
  (w1Ownership \in {"borrowed", "unowned"}) => (~autoReleaseCalled /\ ~stopSucceeded)

V04_4_RespectWindowKeptOpen ==
  (w1RetainedKind = "user_kept_open") => (~autoReleaseCalled /\ ~stopSucceeded)

V04_5_NoUnlockBeforeRequiredRelease ==
  /\ ((w1Status # "accepted") => ((w1RetainedKind = "agy_retained" /\ ~w1LockHeld) => (releaseDone \/ stopSucceeded)))
  /\ ((w1Status = "accepted") => (~w1LockHeld /\ (releaseDone => w1Window = "released")))

V04_6_FollowUpOwnershipTransferSafe ==
  (autoReleaseCalled /\ w1PriorOwner # NULL) =>
    /\ w1Status = "accepted"
    /\ w1FollowUpValid
    /\ w1Owner = w1Worker
    /\ ~w1HandedOn
    /\ w1Origin = w1PriorOwner
    /\ w1Origin # w1Worker
    /\ w1PriorOwner # w1Worker
    /\ w1RetainedKind = "agy_retained"

\* Liveness (V04.6): eligible retained worker is eventually cleaned up given fair available release
EligibleRetained ==
  /\ ((w1Status = "failed" /\ w1LockHeld) \/ (w1Status = "accepted" /\ ~w1LockHeld))
  /\ w1RetainedKind = "agy_retained"
  /\ w1IdentityMatch
  /\ w1Ownership = "owned"
  /\ w1Owner = w1Worker
  /\ ~w1HandedOn
  /\ (w1PriorOwner = NULL \/ FollowUpChainOk)
  /\ (w1Liveness = "exited" \/ (w1Status = "accepted" /\ w1Liveness = "settled_live"))
  /\ w1Window = "retained"
  /\ releaseMode \in {"ok", "gone_ended"}

V04_6_EligibleRetainedEventuallyCleaned ==
  [](EligibleRetained => <> (~w1LockHeld /\ w1Window = "released"))

=============================================================================
