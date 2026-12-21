------------------------------ MODULE Recovery ------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
    Owners,
    Versions,
    MaxCrashes

VARIABLES
    ownerHolder,
    ownerGen,
    ownerPidAlive,
    ownerTermStopped,
    procPhase,
    procExpGen,
    procToken,
    crashes,
    curVer,
    stepPhase,
    replayDone,
    replayedStep,
    replayedPaused,
    intentPending,
    workerStartDone,
    orcaDispatchCount,
    msgRecorded,
    msgAppliedId,
    gatePassed,
    stepAccepted,
    ctrlState,
    ctrlEffect,
    ctrlAppliedCount,
    resultCount,
    resultStatus,
    settledEvent,
    settlementReceipts,
    settlementSnapshot

vars == <<
    ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
    procPhase, procExpGen, procToken, crashes,
    curVer, stepPhase, replayDone, replayedStep, replayedPaused,
    intentPending, workerStartDone, orcaDispatchCount,
    msgRecorded, msgAppliedId, gatePassed, stepAccepted,
    ctrlState, ctrlEffect, ctrlAppliedCount,
    resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot
>>

MaxGen == MaxCrashes + 2
OwnerOrNone == Owners \cup {"none"}
StepPhases == {
    "pending", "intent", "dispatched", "msg_recorded", "gate_passed",
    "accepted", "failed", "unresolved",
    "settling_result", "settling_event", "settling_receipts", "settled_final"
}
CtrlStates == {"none", "requested", "effect_logged", "receipt_written", "rejected"}
ResultStatuses == {"none", "succeeded", "failed", "unknown"}

HasLease(o) ==
    /\ procPhase[o] = "running"
    /\ ownerHolder = o
    /\ ownerGen = procToken[o]
    /\ ownerGen > 0

ActiveStepPhase ==
    stepPhase \in {"pending", "intent", "dispatched", "msg_recorded", "gate_passed"}

TypeOK ==
    /\ ownerHolder \in OwnerOrNone
    /\ ownerGen \in 0..MaxGen
    /\ ownerPidAlive \in [Owners -> BOOLEAN]
    /\ ownerTermStopped \in [Owners -> BOOLEAN]
    /\ procPhase \in [Owners -> {"idle", "checked", "running", "crashed"}]
    /\ procExpGen \in [Owners -> 0..MaxGen]
    /\ procToken \in [Owners -> 0..MaxGen]
    /\ crashes \in 0..MaxCrashes
    /\ curVer \in Versions
    /\ stepPhase \in StepPhases
    /\ replayDone \in BOOLEAN
    /\ replayedStep \in {"pending", "running", "accepted", "failed", "unknown"}
    /\ replayedPaused \in BOOLEAN
    /\ intentPending \in BOOLEAN
    /\ workerStartDone \in [Versions -> BOOLEAN]
    /\ orcaDispatchCount \in [Versions -> 0..2]
    /\ msgRecorded \in [Versions -> BOOLEAN]
    /\ msgAppliedId \in [Versions -> BOOLEAN]
    /\ gatePassed \in [Versions -> BOOLEAN]
    /\ stepAccepted \in [Versions -> BOOLEAN]
    /\ ctrlState \in CtrlStates
    /\ ctrlEffect \in BOOLEAN
    /\ ctrlAppliedCount \in 0..2
    /\ resultCount \in [Versions -> 0..2]
    /\ resultStatus \in [Versions -> ResultStatuses]
    /\ settledEvent \in [Versions -> BOOLEAN]
    /\ settlementReceipts \in [Versions -> BOOLEAN]
    /\ settlementSnapshot \in [Versions -> BOOLEAN]

Init ==
    /\ ownerHolder = "o1"
    /\ ownerGen = 1
    /\ ownerPidAlive = [o \in Owners |-> o = "o1"]
    /\ ownerTermStopped = [o \in Owners |-> o # "o1"]
    /\ procPhase = [o \in Owners |-> IF o = "o1" THEN "running" ELSE "idle"]
    /\ procExpGen = [o \in Owners |-> 0]
    /\ procToken = [o \in Owners |-> IF o = "o1" THEN 1 ELSE 0]
    /\ crashes = 0
    /\ curVer = 1
    /\ stepPhase = "pending"
    /\ replayDone = TRUE
    /\ replayedStep = "pending"
    /\ replayedPaused = FALSE
    /\ intentPending = FALSE
    /\ workerStartDone = [v \in Versions |-> FALSE]
    /\ orcaDispatchCount = [v \in Versions |-> 0]
    /\ msgRecorded = [v \in Versions |-> FALSE]
    /\ msgAppliedId = [v \in Versions |-> FALSE]
    /\ gatePassed = [v \in Versions |-> FALSE]
    /\ stepAccepted = [v \in Versions |-> FALSE]
    /\ ctrlState = "none"
    /\ ctrlEffect = FALSE
    /\ ctrlAppliedCount = 0
    /\ resultCount = [v \in Versions |-> 0]
    /\ resultStatus = [v \in Versions |-> "none"]
    /\ settledEvent = [v \in Versions |-> FALSE]
    /\ settlementReceipts = [v \in Versions |-> FALSE]
    /\ settlementSnapshot = [v \in Versions |-> FALSE]

\* --- Ownership / Takeover lifecycle (takeover.js + store.js) ---

CrashOwner(o) ==
    /\ HasLease(o)
    /\ crashes < MaxCrashes
    /\ stepPhase # "settled_final"
    /\ ownerPidAlive' = [ownerPidAlive EXCEPT ![o] = FALSE]
    /\ procPhase' = [procPhase EXCEPT ![o] = "crashed"]
    /\ crashes' = crashes + 1
    /\ replayDone' = FALSE
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerTermStopped, procExpGen, procToken,
        curVer, stepPhase, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

StopCrashedTerminal(o) ==
    /\ ~ownerPidAlive[o]
    /\ ~ownerTermStopped[o]
    /\ ownerTermStopped' = [ownerTermStopped EXCEPT ![o] = TRUE]
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, procPhase, procExpGen, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

TakeoverReadCheck(o) ==
    /\ procPhase[o] \in {"idle", "crashed"}
    /\ ownerHolder # "none"
    /\ ownerHolder # o
    /\ ~ownerPidAlive[ownerHolder]
    /\ ownerTermStopped[ownerHolder]
    /\ ownerGen < MaxGen
    /\ procPhase' = [procPhase EXCEPT ![o] = "checked"]
    /\ procExpGen' = [procExpGen EXCEPT ![o] = ownerGen]
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

TakeoverCommit(o) ==
    /\ procPhase[o] = "checked"
    /\ procExpGen[o] = ownerGen
    /\ ownerGen < MaxGen
    /\ ownerHolder' = o
    /\ ownerGen' = ownerGen + 1
    /\ procToken' = [procToken EXCEPT ![o] = ownerGen + 1]
    /\ ownerPidAlive' = [ownerPidAlive EXCEPT ![o] = TRUE]
    /\ ownerTermStopped' = [ownerTermStopped EXCEPT ![o] = FALSE]
    /\ procPhase' = [procPhase EXCEPT ![o] = "running"]
    /\ procExpGen' = [procExpGen EXCEPT ![o] = 0]
    /\ UNCHANGED <<
        crashes, curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

TakeoverAbortStale(o) ==
    /\ procPhase[o] = "checked"
    /\ procExpGen[o] # ownerGen
    /\ procPhase' = [procPhase EXCEPT ![o] = "idle"]
    /\ procExpGen' = [procExpGen EXCEPT ![o] = 0]
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* Stale owner token attempting releaseOwnership is fenced out by generation check
StaleReleaseFenced(o) ==
    /\ procToken[o] > 0
    /\ procToken[o] # ownerGen
    /\ procPhase[o] = "crashed"
    /\ procToken' = [procToken EXCEPT ![o] = 0]
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped, procPhase, procExpGen, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* --- Replay & control receipt restoration (run.js takeover path) ---

TakeoverReplay(o) ==
    /\ HasLease(o)
    /\ ~replayDone
    /\ replayDone' = TRUE
    /\ replayedPaused' = ctrlEffect
    /\ replayedStep' =
        IF stepAccepted[curVer] THEN "accepted"
        ELSE IF stepPhase = "failed" THEN "failed"
        ELSE IF stepPhase = "unresolved" THEN "unknown"
        ELSE IF stepPhase \in {"dispatched", "msg_recorded", "gate_passed"} THEN "running"
        ELSE "pending"
    /\ ctrlState' =
        IF ctrlState = "effect_logged" THEN "receipt_written"
        ELSE ctrlState
    /\ msgAppliedId' = [v \in Versions |-> msgAppliedId[v] \/ stepAccepted[v]]
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, stepPhase, intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, gatePassed, stepAccepted,
        ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* --- Control effect before receipt (pause) ---

RequestPause ==
    /\ ctrlState = "none"
    /\ ActiveStepPhase
    /\ ctrlState' = "requested"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

ApplyPauseEffect(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ ctrlState = "requested"
    /\ ActiveStepPhase
    /\ ctrlState' = "effect_logged"
    /\ ctrlEffect' = TRUE
    /\ ctrlAppliedCount' = ctrlAppliedCount + 1
    /\ replayedPaused' = TRUE
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

WritePauseReceipt(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ ctrlState = "effect_logged"
    /\ ctrlState' = "receipt_written"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* --- Dispatch intent boundary (V07.3) ---

WriteDispatchIntent(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "pending"
    /\ stepPhase' = "intent"
    /\ intentPending' = TRUE
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

OrcaWorkerStart(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "intent"
    /\ intentPending
    /\ ~workerStartDone[curVer]
    /\ workerStartDone' = [workerStartDone EXCEPT ![curVer] = TRUE]
    /\ orcaDispatchCount' = [orcaDispatchCount EXCEPT ![curVer] = @ + 1]
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, stepPhase, replayDone, replayedStep, replayedPaused,
        intentPending, msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

WriteDispatched(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "intent"
    /\ workerStartDone[curVer]
    /\ intentPending' = FALSE
    /\ stepPhase' = "dispatched"
    /\ replayedStep' = "running"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedPaused,
        workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

ReconcileIntentAdopted(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "intent"
    /\ intentPending
    /\ workerStartDone[curVer]
    /\ intentPending' = FALSE
    /\ stepPhase' = "dispatched"
    /\ replayedStep' = "running"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedPaused,
        workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

ReconcileIntentUnresolved(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "intent"
    /\ intentPending
    /\ ~workerStartDone[curVer]
    /\ intentPending' = FALSE
    /\ stepPhase' = "unresolved"
    /\ replayedStep' = "unknown"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedPaused,
        workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* --- Worker done, gate_passed before step_accepted (V07.2) ---

RecordWorkerDone(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "dispatched"
    /\ msgRecorded' = [msgRecorded EXCEPT ![curVer] = TRUE]
    /\ stepPhase' = "msg_recorded"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

PassGate(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "msg_recorded"
    /\ msgRecorded[curVer]
    /\ gatePassed' = [gatePassed EXCEPT ![curVer] = TRUE]
    /\ stepPhase' = "gate_passed"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

AcceptAfterGate(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "gate_passed"
    /\ msgRecorded[curVer]
    /\ ~msgAppliedId[curVer]
    /\ gatePassed[curVer]
    /\ stepAccepted' = [stepAccepted EXCEPT ![curVer] = TRUE]
    /\ stepPhase' = "accepted"
    /\ replayedStep' = "accepted"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* Mirrors run.js:2949 + 2768 + check_error loop when gate_passed swallows messageId
GatePassedLostToUnknown(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "gate_passed"
    /\ msgAppliedId[curVer]
    /\ stepPhase' = "unresolved"
    /\ replayedStep' = "unknown"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

FailReportV1(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ curVer = 1
    /\ stepPhase = "msg_recorded"
    /\ msgRecorded[1]
    /\ stepPhase' = "failed"
    /\ replayedStep' = "failed"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

\* --- Interrupted settlement & recovery (V07.4) ---

SettleWriteResult(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase \in {"accepted", "failed", "unresolved"}
    /\ resultCount[curVer] = 0
    /\ resultCount' = [resultCount EXCEPT ![curVer] = @ + 1]
    /\ resultStatus' = [resultStatus EXCEPT ![curVer] =
        IF stepPhase = "accepted" THEN "succeeded"
        ELSE IF stepPhase = "failed" THEN "failed"
        ELSE "unknown"]
    /\ stepPhase' = "settling_result"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        settledEvent, settlementReceipts, settlementSnapshot >>

SettleAppendEvent(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "settling_result"
    /\ resultCount[curVer] = 1
    /\ settledEvent' = [settledEvent EXCEPT ![curVer] = TRUE]
    /\ stepPhase' = "settling_event"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settlementReceipts, settlementSnapshot >>

SettleRestoreReceipts(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "settling_event"
    /\ settledEvent[curVer]
    /\ settlementReceipts' = [settlementReceipts EXCEPT ![curVer] = TRUE]
    /\ ctrlState' =
        IF ctrlState = "requested" THEN "rejected"
        ELSE IF ctrlState = "effect_logged" THEN "receipt_written"
        ELSE ctrlState
    /\ stepPhase' = "settling_receipts"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementSnapshot >>

SettleWriteSnapshot(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ stepPhase = "settling_receipts"
    /\ settlementReceipts[curVer]
    /\ settlementSnapshot' = [settlementSnapshot EXCEPT ![curVer] = TRUE]
    /\ stepPhase' = "settled_final"
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        curVer, replayDone, replayedStep, replayedPaused,
        intentPending, workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts >>

\* Retry advances to version 2 only after version 1 is finalized as failed
RetryToVersion2(o) ==
    /\ HasLease(o)
    /\ replayDone
    /\ curVer = 1
    /\ stepPhase = "settled_final"
    /\ resultStatus[1] = "failed"
    /\ curVer' = 2
    /\ stepPhase' = "pending"
    /\ replayedStep' = "pending"
    /\ intentPending' = FALSE
    /\ UNCHANGED <<
        ownerHolder, ownerGen, ownerPidAlive, ownerTermStopped,
        procPhase, procExpGen, procToken, crashes,
        replayDone, replayedPaused,
        workerStartDone, orcaDispatchCount,
        msgRecorded, msgAppliedId, gatePassed, stepAccepted,
        ctrlState, ctrlEffect, ctrlAppliedCount,
        resultCount, resultStatus, settledEvent, settlementReceipts, settlementSnapshot >>

DoneStutter ==
    /\ stepPhase = "settled_final"
    /\ (curVer = 2 \/ resultStatus[curVer] \in {"succeeded", "unknown"})
    /\ ctrlState \in {"none", "receipt_written", "rejected"}
    /\ replayDone
    /\ \E o \in Owners : HasLease(o)
    /\ UNCHANGED vars

Next ==
    \/ RequestPause
    \/ DoneStutter
    \/ \E o \in Owners :
        \/ CrashOwner(o)
        \/ StopCrashedTerminal(o)
        \/ TakeoverReadCheck(o)
        \/ TakeoverCommit(o)
        \/ TakeoverAbortStale(o)
        \/ StaleReleaseFenced(o)
        \/ TakeoverReplay(o)
        \/ ApplyPauseEffect(o)
        \/ WritePauseReceipt(o)
        \/ WriteDispatchIntent(o)
        \/ OrcaWorkerStart(o)
        \/ WriteDispatched(o)
        \/ ReconcileIntentAdopted(o)
        \/ ReconcileIntentUnresolved(o)
        \/ RecordWorkerDone(o)
        \/ PassGate(o)
        \/ AcceptAfterGate(o)
        \/ GatePassedLostToUnknown(o)
        \/ FailReportV1(o)
        \/ SettleWriteResult(o)
        \/ SettleAppendEvent(o)
        \/ SettleRestoreReceipts(o)
        \/ SettleWriteSnapshot(o)
        \/ RetryToVersion2(o)

Spec == Init /\ [][Next]_vars

\* --- Safety Properties (V07.1 - V07.4) ---

V07_1_ExclusiveOwnership ==
    \A a, b \in Owners : (HasLease(a) /\ HasLease(b)) => a = b

V07_2_ReplayConsistent ==
    /\ ctrlAppliedCount <= 1
    /\ (replayDone /\ ctrlEffect) => replayedPaused
    /\ (replayDone /\ stepAccepted[curVer]) => (replayedStep = "accepted")
    /\ (stepPhase = "gate_passed" /\ replayDone) => (msgRecorded[curVer] /\ ~msgAppliedId[curVer])
    /\ (stepPhase = "settled_final") => (ctrlState # "effect_logged")

V07_3_NoDuplicateDispatch ==
    \A v \in Versions : orcaDispatchCount[v] <= 1

V07_4_SettlementNoLossNoDup ==
    /\ \A v \in Versions : resultCount[v] <= 1
    /\ \A v \in Versions : settledEvent[v] => resultCount[v] = 1
    /\ \A v \in Versions :
        (v < curVer \/ (v = curVer /\ stepPhase = "settled_final")) =>
            (resultCount[v] = 1 /\ settledEvent[v] /\ settlementSnapshot[v])

=============================================================================
