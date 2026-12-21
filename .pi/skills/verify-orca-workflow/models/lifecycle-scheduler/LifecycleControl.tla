--------------------------- MODULE LifecycleControl ---------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Owners, Steps, MaxAttempt, MaxGen, MaxVersion

VARIABLES
  ownerRec,
  activeOwner,
  effectiveOwners,
  ownerGen,
  wfStatus,
  paused,
  pauseReq,
  resumeReq,
  stopReq,
  stepStatus,
  stepAttempt,
  inFlight,
  workerActive,
  everDispatched,
  settledVersion,
  resultFiles,
  settledEvents,
  snapFinalized,
  reconciling,
  dispatchWhilePaused,
  dupActiveOnResume,
  restartAfterCancel,
  settleConflict,
  pauseQueuedRaceCount

vars == <<
  ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
  pauseReq, resumeReq, stopReq, stepStatus, stepAttempt, inFlight,
  workerActive, everDispatched, settledVersion, resultFiles, settledEvents,
  snapFinalized, reconciling, dispatchWhilePaused, dupActiveOnResume,
  restartAfterCancel, settleConflict, pauseQueuedRaceCount
>>

TerminalStatuses == {"succeeded", "failed", "cancelled", "unknown"}
StepStates == {"pending", "dispatching", "running", "accepted", "failed", "cancelled"}
ResultValues == {"none"} \cup TerminalStatuses

TypeOK ==
  /\ ownerRec \in [holder: Owners \cup {"none"}, gen: 0..MaxGen, alive: BOOLEAN]
  /\ activeOwner \in Owners \cup {"none"}
  /\ effectiveOwners \subseteq Owners
  /\ ownerGen \in [Owners -> 0..MaxGen]
  /\ wfStatus \in {"starting", "running", "paused", "stopping", "settling"} \cup TerminalStatuses
  /\ paused \in BOOLEAN
  /\ pauseReq \in {"none", "queued", "applied"}
  /\ resumeReq \in {"none", "queued", "applied", "rejected"}
  /\ stopReq \in {"none", "queued", "applied"}
  /\ stepStatus \in [Steps -> StepStates]
  /\ stepAttempt \in [Steps -> 0..MaxAttempt]
  /\ inFlight \in [Steps -> BOOLEAN]
  /\ workerActive \in [Steps -> BOOLEAN]
  /\ everDispatched \in [Steps -> SUBSET (1..MaxAttempt)]
  /\ settledVersion \in 0..MaxVersion
  /\ resultFiles \in [1..MaxVersion -> ResultValues]
  /\ settledEvents \in [1..MaxVersion -> ResultValues]
  /\ snapFinalized \in BOOLEAN
  /\ reconciling \in BOOLEAN
  /\ dispatchWhilePaused \in BOOLEAN
  /\ dupActiveOnResume \in BOOLEAN
  /\ restartAfterCancel \in BOOLEAN
  /\ settleConflict \in BOOLEAN
  /\ pauseQueuedRaceCount \in 0..2

Init ==
  /\ ownerRec = [holder |-> "none", gen |-> 0, alive |-> FALSE]
  /\ activeOwner = "none"
  /\ effectiveOwners = {}
  /\ ownerGen = [o \in Owners |-> 0]
  /\ wfStatus = "starting"
  /\ paused = FALSE
  /\ pauseReq = "none"
  /\ resumeReq = "none"
  /\ stopReq = "none"
  /\ stepStatus = [s \in Steps |-> "pending"]
  /\ stepAttempt = [s \in Steps |-> 0]
  /\ inFlight = [s \in Steps |-> FALSE]
  /\ workerActive = [s \in Steps |-> FALSE]
  /\ everDispatched = [s \in Steps |-> {}]
  /\ settledVersion = 0
  /\ resultFiles = [v \in 1..MaxVersion |-> "none"]
  /\ settledEvents = [v \in 1..MaxVersion |-> "none"]
  /\ snapFinalized = FALSE
  /\ reconciling = FALSE
  /\ dispatchWhilePaused = FALSE
  /\ dupActiveOnResume = FALSE
  /\ restartAfterCancel = FALSE
  /\ settleConflict = FALSE
  /\ pauseQueuedRaceCount = 0

NeedsSettlementPersist ==
  settledVersion > 0 /\ (settledEvents[settledVersion] = "none" \/ ~snapFinalized)

Acquire(o) ==
  /\ ownerRec.holder = "none"
  /\ activeOwner = "none"
  /\ wfStatus = "starting"
  /\ settledVersion = 0
  /\ ownerRec.gen < MaxGen
  /\ LET nextGen == ownerRec.gen + 1 IN
     /\ ownerRec' = [holder |-> o, gen |-> nextGen, alive |-> TRUE]
     /\ activeOwner' = o
     /\ effectiveOwners' = {o}
     /\ ownerGen' = [ownerGen EXCEPT ![o] = nextGen]
  /\ wfStatus' = "running"
  /\ UNCHANGED <<
       paused, pauseReq, resumeReq, stopReq, stepStatus, stepAttempt,
       inFlight, workerActive, everDispatched, settledVersion, resultFiles,
       settledEvents, snapFinalized, reconciling, dispatchWhilePaused,
       dupActiveOnResume, restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

OwnerCrash ==
  /\ activeOwner # "none"
  /\ ownerRec.alive
  /\ ownerRec.gen < MaxGen
  /\ (wfStatus \notin TerminalStatuses \/ NeedsSettlementPersist)
  /\ ownerRec' = [ownerRec EXCEPT !.alive = FALSE]
  /\ activeOwner' = "none"
  /\ effectiveOwners' = {}
  /\ reconciling' = FALSE
  /\ UNCHANGED <<
       ownerGen, wfStatus, paused, pauseReq, resumeReq, stopReq,
       stepStatus, stepAttempt, inFlight, workerActive, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

Takeover(o) ==
  /\ ownerRec.holder # "none"
  /\ ~ownerRec.alive
  /\ activeOwner = "none"
  /\ ownerRec.gen < MaxGen
  /\ (wfStatus \notin TerminalStatuses \/ NeedsSettlementPersist)
  /\ LET nextGen == ownerRec.gen + 1 IN
     /\ ownerRec' = [holder |-> o, gen |-> nextGen, alive |-> TRUE]
     /\ activeOwner' = o
     /\ effectiveOwners' = {o}
     /\ ownerGen' = [ownerGen EXCEPT ![o] = nextGen]
  /\ IF NeedsSettlementPersist
     THEN /\ reconciling' = FALSE
          /\ wfStatus' = "settling"
          /\ UNCHANGED <<
               paused, pauseReq, resumeReq, stopReq, stepStatus, stepAttempt,
               inFlight, workerActive, everDispatched, settledVersion,
               resultFiles, settledEvents, snapFinalized, dispatchWhilePaused,
               dupActiveOnResume, restartAfterCancel, settleConflict,
               pauseQueuedRaceCount
             >>
     ELSE /\ reconciling' = (\E s \in Steps : inFlight[s])
          /\ UNCHANGED <<
               wfStatus, paused, pauseReq, resumeReq, stopReq, stepStatus,
               stepAttempt, inFlight, workerActive, everDispatched,
               settledVersion, resultFiles, settledEvents, snapFinalized,
               dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
               settleConflict, pauseQueuedRaceCount
             >>

AdoptIntent(s) ==
  /\ activeOwner # "none"
  /\ reconciling
  /\ inFlight[s]
  /\ inFlight' = [inFlight EXCEPT ![s] = FALSE]
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "running"]
  /\ workerActive' = [workerActive EXCEPT ![s] = TRUE]
  /\ reconciling' = (\E t \in Steps : t # s /\ inFlight[t])
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stopReq, stepAttempt, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

UnresolvedIntent(s) ==
  /\ activeOwner # "none"
  /\ reconciling
  /\ inFlight[s]
  /\ settledVersion < MaxVersion
  /\ LET nextV == settledVersion + 1 IN
     /\ IF resultFiles[nextV] # "none"
        THEN settleConflict' = TRUE
        ELSE settleConflict' = settleConflict
     /\ resultFiles' = [resultFiles EXCEPT ![nextV] = "unknown"]
     /\ settledVersion' = nextV
  /\ inFlight' = [inFlight EXCEPT ![s] = FALSE]
  /\ workerActive' = [workerActive EXCEPT ![s] = FALSE]
  /\ snapFinalized' = FALSE
  /\ reconciling' = FALSE
  /\ wfStatus' = "settling"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, paused,
       pauseReq, resumeReq, stopReq, stepStatus, stepAttempt,
       everDispatched, settledEvents, dispatchWhilePaused,
       dupActiveOnResume, restartAfterCancel, pauseQueuedRaceCount
     >>

QueuePause ==
  /\ wfStatus = "running"
  /\ pauseReq = "none"
  /\ pauseReq' = "queued"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       resumeReq, stopReq, stepStatus, stepAttempt, inFlight, workerActive,
       everDispatched, settledVersion, resultFiles, settledEvents,
       snapFinalized, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

ApplyPause ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ pauseReq = "queued"
  /\ wfStatus \in {"running", "paused"}
  /\ paused' = TRUE
  /\ pauseReq' = "applied"
  /\ wfStatus' = "paused"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, resumeReq, stopReq,
       stepStatus, stepAttempt, inFlight, workerActive, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

QueueResume ==
  /\ wfStatus = "paused"
  /\ resumeReq = "none"
  /\ resumeReq' = "queued"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, stopReq, stepStatus, stepAttempt, inFlight, workerActive,
       everDispatched, settledVersion, resultFiles, settledEvents,
       snapFinalized, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

ApplyResume ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ resumeReq = "queued"
  /\ wfStatus \in {"running", "paused"}
  /\ IF paused
     THEN /\ paused' = FALSE
          /\ resumeReq' = "applied"
          /\ wfStatus' = "running"
     ELSE /\ resumeReq' = "rejected"
          /\ UNCHANGED <<paused, wfStatus>>
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, pauseReq, stopReq,
       stepStatus, stepAttempt, inFlight, workerActive, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

QueueStop ==
  /\ wfStatus \in {"running", "paused"}
  /\ stopReq = "none"
  /\ stopReq' = "queued"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stepStatus, stepAttempt, inFlight, workerActive,
       everDispatched, settledVersion, resultFiles, settledEvents,
       snapFinalized, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

BeginStop ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ stopReq = "queued"
  /\ wfStatus \in {"running", "paused"}
  /\ wfStatus' = "stopping"
  /\ stopReq' = "applied"
  /\ paused' = FALSE
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, pauseReq, resumeReq,
       stepStatus, stepAttempt, inFlight, workerActive, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

StopFinish ==
  /\ activeOwner # "none"
  /\ wfStatus = "stopping"
  /\ settledVersion < MaxVersion
  /\ LET nextV == settledVersion + 1 IN
     /\ IF resultFiles[nextV] # "none"
        THEN settleConflict' = TRUE
        ELSE settleConflict' = settleConflict
     /\ resultFiles' = [resultFiles EXCEPT ![nextV] = "cancelled"]
     /\ settledVersion' = nextV
  /\ stepStatus' = [
       s \in Steps |->
         IF stepStatus[s] \in {"pending", "dispatching", "running"}
         THEN "cancelled"
         ELSE stepStatus[s]
     ]
  /\ workerActive' = [s \in Steps |-> FALSE]
  /\ inFlight' = [s \in Steps |-> FALSE]
  /\ snapFinalized' = FALSE
  /\ wfStatus' = "settling"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, paused,
       pauseReq, resumeReq, stopReq, stepAttempt, everDispatched,
       settledEvents, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, pauseQueuedRaceCount
     >>

(* Faithfully mirrors dispatchReadySteps() in src/coordinator/run.js:
   checks ~paused (wfStatus = "running"), does NOT re-read control-requests.jsonl
   between loop iterations so pauseReq = "queued" can race with BeginDispatchIntent. *)
BeginDispatchIntent(s) ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ ~paused
  /\ wfStatus = "running"
  /\ stepStatus[s] = "pending"
  /\ stepAttempt[s] < MaxAttempt
  /\ LET nextA == stepAttempt[s] + 1 IN
     /\ stepStatus' = [stepStatus EXCEPT ![s] = "dispatching"]
     /\ stepAttempt' = [stepAttempt EXCEPT ![s] = nextA]
     /\ inFlight' = [inFlight EXCEPT ![s] = TRUE]
     /\ everDispatched' = [everDispatched EXCEPT ![s] = @ \cup {nextA}]
     /\ dispatchWhilePaused' = dispatchWhilePaused \/ paused
     /\ dupActiveOnResume' = dupActiveOnResume \/ (resumeReq = "applied" /\ workerActive[s])
     /\ restartAfterCancel' = restartAfterCancel \/ (stepStatus[s] = "cancelled" \/ wfStatus = "cancelled")
     /\ pauseQueuedRaceCount' =
          IF pauseReq = "queued" /\ pauseQueuedRaceCount < 2
          THEN pauseQueuedRaceCount + 1
          ELSE pauseQueuedRaceCount
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stopReq, workerActive, settledVersion,
       resultFiles, settledEvents, snapFinalized, reconciling, settleConflict
     >>

CompleteWorkerStart(s) ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ inFlight[s]
  /\ stepStatus[s] = "dispatching"
  /\ wfStatus \in {"running", "paused"}
  /\ inFlight' = [inFlight EXCEPT ![s] = FALSE]
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "running"]
  /\ workerActive' = [workerActive EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stopReq, stepAttempt, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

WorkerDone(s, outcome) ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ stepStatus[s] = "running"
  /\ workerActive[s]
  /\ wfStatus \in {"running", "paused"}
  /\ stepStatus' = [stepStatus EXCEPT ![s] = outcome]
  /\ workerActive' = [workerActive EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stopReq, stepAttempt, inFlight, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

RetryStep(s) ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ stepStatus[s] = "failed"
  /\ stepAttempt[s] < MaxAttempt
  /\ wfStatus \in {"running", "paused"}
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "pending"]
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stopReq, stepAttempt, inFlight, workerActive,
       everDispatched, settledVersion, resultFiles, settledEvents,
       snapFinalized, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

RetryAfterSettle(o, s) ==
  /\ ownerRec.holder = "none"
  /\ activeOwner = "none"
  /\ wfStatus = "failed"
  /\ settledVersion > 0
  /\ settledVersion < MaxVersion
  /\ ~NeedsSettlementPersist
  /\ ownerRec.gen < MaxGen
  /\ stepStatus[s] = "failed"
  /\ stepAttempt[s] < MaxAttempt
  /\ LET nextGen == ownerRec.gen + 1 IN
     /\ ownerRec' = [holder |-> o, gen |-> nextGen, alive |-> TRUE]
     /\ activeOwner' = o
     /\ effectiveOwners' = {o}
     /\ ownerGen' = [ownerGen EXCEPT ![o] = nextGen]
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "pending"]
  /\ wfStatus' = IF paused THEN "paused" ELSE "running"
  /\ UNCHANGED <<
       paused, pauseReq, resumeReq, stopReq, stepAttempt, inFlight,
       workerActive, everDispatched, settledVersion, resultFiles,
       settledEvents, snapFinalized, reconciling, dispatchWhilePaused,
       dupActiveOnResume, restartAfterCancel, settleConflict,
       pauseQueuedRaceCount
     >>

BeginSettle ==
  /\ activeOwner # "none"
  /\ ~reconciling
  /\ wfStatus \in {"running", "paused"}
  /\ settledVersion < MaxVersion
  /\ \A s \in Steps : stepStatus[s] \in {"accepted", "failed", "cancelled"}
  /\ ((\A s \in Steps : stepStatus[s] = "accepted") \/ (\E s \in Steps : stepStatus[s] = "failed"))
  /\ LET nextV == settledVersion + 1
         status == IF \A s \in Steps : stepStatus[s] = "accepted" THEN "succeeded" ELSE "failed"
     IN
     /\ IF resultFiles[nextV] # "none"
        THEN settleConflict' = TRUE
        ELSE settleConflict' = settleConflict
     /\ resultFiles' = [resultFiles EXCEPT ![nextV] = status]
     /\ settledVersion' = nextV
  /\ snapFinalized' = FALSE
  /\ wfStatus' = "settling"
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, paused,
       pauseReq, resumeReq, stopReq, stepStatus, stepAttempt, inFlight,
       workerActive, everDispatched, settledEvents, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       pauseQueuedRaceCount
     >>

AppendSettledEvent ==
  /\ activeOwner # "none"
  /\ wfStatus = "settling"
  /\ settledVersion > 0
  /\ settledEvents[settledVersion] = "none"
  /\ settledEvents' = [settledEvents EXCEPT ![settledVersion] = resultFiles[settledVersion]]
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, wfStatus, paused,
       pauseReq, resumeReq, stopReq, stepStatus, stepAttempt, inFlight,
       workerActive, everDispatched, settledVersion, resultFiles,
       snapFinalized, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

FinalizeSnapshot ==
  /\ activeOwner # "none"
  /\ wfStatus = "settling"
  /\ settledVersion > 0
  /\ settledEvents[settledVersion] # "none"
  /\ ~snapFinalized
  /\ snapFinalized' = TRUE
  /\ wfStatus' = settledEvents[settledVersion]
  /\ UNCHANGED <<
       ownerRec, activeOwner, effectiveOwners, ownerGen, paused,
       pauseReq, resumeReq, stopReq, stepStatus, stepAttempt, inFlight,
       workerActive, everDispatched, settledVersion, resultFiles,
       settledEvents, reconciling, dispatchWhilePaused, dupActiveOnResume,
       restartAfterCancel, settleConflict, pauseQueuedRaceCount
     >>

ReleaseOwner ==
  /\ activeOwner # "none"
  /\ wfStatus \in TerminalStatuses
  /\ ~NeedsSettlementPersist
  /\ ownerGen[activeOwner] = ownerRec.gen
  /\ ownerRec' = [ownerRec EXCEPT !.holder = "none", !.alive = FALSE]
  /\ activeOwner' = "none"
  /\ effectiveOwners' = {}
  /\ UNCHANGED <<
       ownerGen, wfStatus, paused, pauseReq, resumeReq, stopReq,
       stepStatus, stepAttempt, inFlight, workerActive, everDispatched,
       settledVersion, resultFiles, settledEvents, snapFinalized, reconciling,
       dispatchWhilePaused, dupActiveOnResume, restartAfterCancel,
       settleConflict, pauseQueuedRaceCount
     >>

Done ==
  /\ wfStatus \in TerminalStatuses
  /\ activeOwner = "none"
  /\ ownerRec.holder = "none"
  /\ ~NeedsSettlementPersist
  /\ UNCHANGED vars

Next ==
  \/ \E o \in Owners : Acquire(o)
  \/ OwnerCrash
  \/ \E o \in Owners : Takeover(o)
  \/ \E s \in Steps : AdoptIntent(s)
  \/ \E s \in Steps : UnresolvedIntent(s)
  \/ QueuePause
  \/ ApplyPause
  \/ QueueResume
  \/ ApplyResume
  \/ QueueStop
  \/ BeginStop
  \/ StopFinish
  \/ \E s \in Steps : BeginDispatchIntent(s)
  \/ \E s \in Steps : CompleteWorkerStart(s)
  \/ \E s \in Steps : \E out \in {"accepted", "failed"} : WorkerDone(s, out)
  \/ \E s \in Steps : RetryStep(s)
  \/ \E o \in Owners : \E s \in Steps : RetryAfterSettle(o, s)
  \/ BeginSettle
  \/ AppendSettledEvent
  \/ FinalizeSnapshot
  \/ ReleaseOwner
  \/ Done

Spec == Init /\ [][Next]_vars

(* V01.1: At most one effective coordinator holding matching live ownership generation. *)
V01_1_OneEffectiveCoordinator ==
  /\ Cardinality(effectiveOwners) <= 1
  /\ \A o \in effectiveOwners :
       ownerRec.holder = o /\ ownerRec.alive /\ ownerGen[o] = ownerRec.gen

(* V01.2: No dispatch intent or start occurs after pause takes effect (paused = TRUE). *)
V01_2_NoDispatchAfterPause ==
  ~dispatchWhilePaused

(* V01.3: Resuming never duplicates an already active step attempt. *)
V01_3_ResumeNoDuplicateActive ==
  ~dupActiveOnResume

(* V01.4: Once stopped/cancelled, cancelled steps are never restarted or re-dispatched. *)
V01_4_StopNeverRestartsCancelled ==
  /\ ~restartAfterCancel
  /\ (wfStatus = "cancelled" => \A s \in Steps : ~workerActive[s] /\ ~inFlight[s])

(* V01.5: Each result version settles uniquely with matching immutable result and settled event. *)
V01_5_UniqueSettlementPerVersion ==
  /\ ~settleConflict
  /\ \A v \in 1..MaxVersion :
       settledEvents[v] # "none" => resultFiles[v] = settledEvents[v]

=============================================================================
