---- MODULE GateLifecycle ----
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxAttempts,
    MaxRepairs,
    MaxRetries,
    MaxTakeovers

VARIABLES
    hostSupported,
    stepStatus,
    wfStatus,
    attempt,
    currentDispatch,
    oldDispatches,
    lockHeld,
    window,
    gatePhase,
    gateEvalAttempt,
    gatePassedForAttempt,
    lastGateAttempt,
    lastGatePassed,
    gateTimedOut,
    gateFixes,
    repairCount,
    workerClaimedGate,
    acceptedFromAttempt,
    acceptedGatePassed,
    releasePending,
    workerEndedProven,
    stopRequested,
    stopHandled,
    stopProvenFlag,
    retryRequested,
    retryCount,
    retried,
    takeoverCount,
    repairDispatched

vars == <<
    hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
    lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
    lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
    workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
    workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
    retryRequested, retryCount, retried, takeoverCount, repairDispatched
>>

StepStatuses == {"pending", "dispatching", "running", "accepted", "failed", "cancelled", "unknown"}
WfStatuses == {"starting", "running", "stopping", "succeeded", "failed", "cancelled", "unknown"}
Windows == {"none", "open", "retained", "released"}
GatePhases == {"idle", "running", "passed", "failed", "timed_out"}

Init ==
    /\ hostSupported \in {TRUE, FALSE}
    /\ stepStatus = "pending"
    /\ wfStatus = "running"
    /\ attempt = 0
    /\ currentDispatch = 0
    /\ oldDispatches = {}
    /\ lockHeld = FALSE
    /\ window = "none"
    /\ gatePhase = "idle"
    /\ gateEvalAttempt = 0
    /\ gatePassedForAttempt = 0
    /\ lastGateAttempt = 0
    /\ lastGatePassed = FALSE
    /\ gateTimedOut = FALSE
    /\ gateFixes = 0
    /\ repairCount = 0
    /\ workerClaimedGate = FALSE
    /\ acceptedFromAttempt = 0
    /\ acceptedGatePassed = FALSE
    /\ releasePending = FALSE
    /\ workerEndedProven = FALSE
    /\ stopRequested = FALSE
    /\ stopHandled = FALSE
    /\ stopProvenFlag = FALSE
    /\ retryRequested = FALSE
    /\ retryCount = 0
    /\ retried = FALSE
    /\ takeoverCount = 0
    /\ repairDispatched = FALSE

\* src/coordinator/run.js: dispatchReadySteps -> resolveGateCommand check before lock & workerStart
HostCheckFail ==
    /\ wfStatus = "running"
    /\ stepStatus = "pending"
    /\ ~hostSupported
    /\ ~stopRequested
    /\ stepStatus' = "failed"
    /\ lastGateAttempt' = 0
    /\ lastGatePassed' = FALSE
    /\ wfStatus' = "failed"
    /\ UNCHANGED <<
        hostSupported, attempt, currentDispatch, oldDispatches, lockHeld, window,
        gatePhase, gateEvalAttempt, gatePassedForAttempt, gateTimedOut, gateFixes,
        repairCount, workerClaimedGate, acceptedFromAttempt, acceptedGatePassed,
        releasePending, workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* src/coordinator/run.js: dispatchReadySteps -> writeLocks.acquire + appendEvent(dispatch_intent)
AcquireAndIntent ==
    /\ wfStatus = "running"
    /\ stepStatus = "pending"
    /\ hostSupported
    /\ ~stopRequested
    /\ attempt < MaxAttempts
    /\ attempt' = attempt + 1
    /\ lockHeld' = TRUE
    /\ stepStatus' = "dispatching"
    /\ window' = "open"
    /\ workerClaimedGate' = FALSE
    /\ gateTimedOut' = FALSE
    /\ workerEndedProven' = FALSE
    /\ repairDispatched' = FALSE
    /\ UNCHANGED <<
        hostSupported, wfStatus, currentDispatch, oldDispatches, gatePhase,
        gateEvalAttempt, gatePassedForAttempt, lastGateAttempt, lastGatePassed,
        gateFixes, repairCount, acceptedFromAttempt, acceptedGatePassed,
        releasePending, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount
        >>

\* src/coordinator/run.js: dispatchReadySteps -> workerStart succeeds (keepOpen: true for AGY gated)
WorkerStartOk ==
    /\ wfStatus = "running"
    /\ stepStatus = "dispatching"
    /\ currentDispatch' = attempt
    /\ stepStatus' = "running"
    /\ window' = "retained"
    /\ UNCHANGED <<
        hostSupported, wfStatus, attempt, oldDispatches, lockHeld, gatePhase,
        gateEvalAttempt, gatePassedForAttempt, lastGateAttempt, lastGatePassed,
        gateTimedOut, gateFixes, repairCount, workerClaimedGate,
        acceptedFromAttempt, acceptedGatePassed, releasePending, workerEndedProven,
        stopRequested, stopHandled, stopProvenFlag, retryRequested, retryCount,
        retried, takeoverCount, repairDispatched
        >>

\* src/coordinator/run.js: handleMessages(worker_done) -> validateReport -> start runGate
\* Worker may claim node-gate=passed in its report, but coordinator always executes runGate.
WorkerDoneStartGate ==
    /\ wfStatus = "running"
    /\ stepStatus = "running"
    /\ gatePhase = "idle"
    /\ currentDispatch = attempt
    /\ workerClaimedGate' \in {FALSE, TRUE}
    /\ gatePhase' = "running"
    /\ gateEvalAttempt' = attempt
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePassedForAttempt, lastGateAttempt, lastGatePassed,
        gateTimedOut, gateFixes, repairCount, acceptedFromAttempt, acceptedGatePassed,
        releasePending, workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* src/gate/runner.js: child closes with exitCode = 0 before timeout
GateResolvePass ==
    /\ gatePhase = "running"
    /\ ~gateTimedOut
    /\ gatePhase' = "passed"
    /\ gatePassedForAttempt' = gateEvalAttempt
    /\ lastGateAttempt' = gateEvalAttempt
    /\ lastGatePassed' = TRUE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gateEvalAttempt, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* src/gate/runner.js: child closes with non-zero exitCode
GateResolveFail ==
    /\ gatePhase = "running"
    /\ ~gateTimedOut
    /\ gatePhase' = "failed"
    /\ lastGateAttempt' = gateEvalAttempt
    /\ lastGatePassed' = FALSE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gateEvalAttempt, gatePassedForAttempt, gateTimedOut,
        gateFixes, repairCount, workerClaimedGate, acceptedFromAttempt,
        acceptedGatePassed, releasePending, workerEndedProven, stopRequested,
        stopHandled, stopProvenFlag, retryRequested, retryCount, retried,
        takeoverCount, repairDispatched
        >>

\* src/gate/runner.js: timeout fires (ETIMEDOUT) before close; sets timedOut=TRUE & settled=TRUE
GateResolveTimeout ==
    /\ gatePhase = "running"
    /\ ~gateTimedOut
    /\ gatePhase' = "timed_out"
    /\ gateTimedOut' = TRUE
    /\ lastGateAttempt' = gateEvalAttempt
    /\ lastGatePassed' = FALSE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gateEvalAttempt, gatePassedForAttempt, gateFixes,
        repairCount, workerClaimedGate, acceptedFromAttempt, acceptedGatePassed,
        releasePending, workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* src/gate/runner.js: late child close(0) after timeout is ignored by settled guard
GateLateCloseAfterTimeout ==
    /\ gateTimedOut
    /\ gatePhase = "timed_out"
    /\ UNCHANGED vars

\* src/coordinator/run.js: handleMessages -> gate_passed -> step_accepted + release write lock
CommitGatePass ==
    /\ wfStatus = "running"
    /\ stepStatus = "running"
    /\ gatePhase = "passed"
    /\ ~gateTimedOut
    /\ gateEvalAttempt = attempt
    /\ gatePassedForAttempt = attempt
    /\ stepStatus' = "accepted"
    /\ acceptedFromAttempt' = gateEvalAttempt
    /\ acceptedGatePassed' = TRUE
    /\ lockHeld' = FALSE
    /\ window' = "released"
    /\ gatePhase' = "idle"
    /\ UNCHANGED <<
        hostSupported, wfStatus, attempt, currentDispatch, oldDispatches,
        gateEvalAttempt, gatePassedForAttempt, lastGateAttempt, lastGatePassed,
        gateTimedOut, gateFixes, repairCount, workerClaimedGate, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* src/coordinator/run.js: dispatchGateFix (real guard: gateFixes < 1, keeps write lock held!)
HandleGateFailStartRepair ==
    /\ wfStatus = "running"
    /\ stepStatus = "running"
    /\ gatePhase \in {"failed", "timed_out"}
    /\ gateFixes < 1
    /\ gateFixes < MaxRepairs
    /\ attempt < MaxAttempts
    /\ oldDispatches' = oldDispatches \cup {currentDispatch}
    /\ gateFixes' = gateFixes + 1
    /\ repairCount' = repairCount + 1
    /\ attempt' = attempt + 1
    /\ currentDispatch' = attempt + 1
    /\ stepStatus' = "running"
    /\ window' = "retained"
    /\ gatePhase' = "idle"
    /\ gateEvalAttempt' = 0
    /\ gateTimedOut' = FALSE
    /\ workerClaimedGate' = FALSE
    /\ repairDispatched' = TRUE
    /\ UNCHANGED <<
        hostSupported, wfStatus, lockHeld, gatePassedForAttempt, lastGateAttempt,
        lastGatePassed, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount
        >>

\* src/coordinator/run.js: dispatchGateFix throws (e.g. follow-up and fallback fail) -> gate_fix_failed -> step_failed
HandleGateFailFixFailed ==
    /\ wfStatus = "running"
    /\ stepStatus = "running"
    /\ gatePhase \in {"failed", "timed_out"}
    /\ gateFixes < 1
    /\ stepStatus' = "failed"
    /\ gatePhase' = "idle"
    /\ releasePending' = TRUE
    /\ repairDispatched' = FALSE
    /\ UNCHANGED <<
        hostSupported, wfStatus, attempt, currentDispatch, oldDispatches, lockHeld,
        window, gateEvalAttempt, gatePassedForAttempt, lastGateAttempt, lastGatePassed,
        gateTimedOut, gateFixes, repairCount, workerClaimedGate,
        acceptedFromAttempt, acceptedGatePassed, workerEndedProven,
        stopRequested, stopHandled, stopProvenFlag, retryRequested, retryCount,
        retried, takeoverCount
        >>

\* src/coordinator/run.js: gate repair exhausted (gateFixes >= 1 or attempt limit reached)
HandleGateFailExhausted ==
    /\ wfStatus = "running"
    /\ stepStatus = "running"
    /\ gatePhase \in {"failed", "timed_out"}
    /\ (gateFixes >= 1 \/ attempt >= MaxAttempts)
    /\ stepStatus' = "failed"
    /\ gatePhase' = "idle"
    /\ releasePending' = TRUE
    /\ repairDispatched' = FALSE
    /\ UNCHANGED <<
        hostSupported, wfStatus, attempt, currentDispatch, oldDispatches, lockHeld,
        window, gateEvalAttempt, gatePassedForAttempt, lastGateAttempt, lastGatePassed,
        gateTimedOut, gateFixes, repairCount, workerClaimedGate,
        acceptedFromAttempt, acceptedGatePassed, workerEndedProven,
        stopRequested, stopHandled, stopProvenFlag, retryRequested, retryCount,
        retried, takeoverCount
        >>

\* src/coordinator/run.js: tryReleaseFailedStepWriteLock (after gate failure exhausted, never during repair!)
ReleaseFailedWorkerOk ==
    /\ stepStatus = "failed"
    /\ releasePending
    /\ lockHeld' = FALSE
    /\ window' = "released"
    /\ releasePending' = FALSE
    /\ workerEndedProven' = TRUE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        gatePhase, gateEvalAttempt, gatePassedForAttempt, lastGateAttempt,
        lastGatePassed, gateTimedOut, gateFixes, repairCount, workerClaimedGate,
        acceptedFromAttempt, acceptedGatePassed, stopRequested, stopHandled,
        stopProvenFlag, retryRequested, retryCount, retried, takeoverCount,
        repairDispatched
        >>

ReleaseFailedWorkerBlocked ==
    /\ stepStatus = "failed"
    /\ releasePending
    /\ releasePending' = FALSE
    /\ workerEndedProven' = FALSE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
        lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, stopRequested,
        stopHandled, stopProvenFlag, retryRequested, retryCount, retried,
        takeoverCount, repairDispatched
        >>

\* External user stop request (allowed while running or failed before settlement)
RequestStop ==
    /\ wfStatus = "running"
    /\ ~stopRequested
    /\ ~stopHandled
    /\ stopRequested' = TRUE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
        lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopHandled, stopProvenFlag, retryRequested, retryCount,
        retried, takeoverCount, repairDispatched
        >>

\* src/coordinator/run.js: handleStop (runs when gatePhase = "idle", after await runGate returns)
HandleStopPendingOrFailed ==
    /\ wfStatus = "running"
    /\ stopRequested
    /\ ~stopHandled
    /\ gatePhase = "idle"
    /\ stepStatus \in {"pending", "failed", "accepted"}
    /\ ~releasePending
    /\ stopHandled' = TRUE
    /\ stopProvenFlag' = TRUE
    /\ wfStatus' = "cancelled"
    /\ stepStatus' = IF stepStatus = "pending" THEN "cancelled" ELSE stepStatus
    /\ lockHeld' = IF stepStatus = "pending" THEN FALSE ELSE lockHeld
    /\ retryRequested' = FALSE
    /\ UNCHANGED <<
        hostSupported, attempt, currentDispatch, oldDispatches, window,
        gatePhase, gateEvalAttempt, gatePassedForAttempt, lastGateAttempt,
        lastGatePassed, gateTimedOut, gateFixes, repairCount, workerClaimedGate,
        acceptedFromAttempt, acceptedGatePassed, releasePending, workerEndedProven,
        stopRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* src/coordinator/window.js: canStopWorker rejects step.window = "retained" -> unknown (fail-closed)
HandleStopActive ==
    /\ wfStatus = "running"
    /\ stopRequested
    /\ ~stopHandled
    /\ gatePhase = "idle"
    /\ stepStatus \in {"dispatching", "running"}
    /\ stopHandled' = TRUE
    /\ IF window = "retained"
       THEN /\ stopProvenFlag' = FALSE
            /\ wfStatus' = "unknown"
            /\ UNCHANGED <<stepStatus, lockHeld, window>>
       ELSE \/ /\ stopProvenFlag' = TRUE
               /\ wfStatus' = "cancelled"
               /\ stepStatus' = "cancelled"
               /\ lockHeld' = FALSE
               /\ window' = "released"
            \/ /\ stopProvenFlag' = FALSE
               /\ wfStatus' = "unknown"
               /\ UNCHANGED <<stepStatus, lockHeld, window>>
    /\ UNCHANGED <<
        hostSupported, attempt, currentDispatch, oldDispatches,
        gatePhase, gateEvalAttempt, gatePassedForAttempt, lastGateAttempt,
        lastGatePassed, gateTimedOut, gateFixes, repairCount, workerClaimedGate,
        acceptedFromAttempt, acceptedGatePassed, releasePending, workerEndedProven,
        stopRequested, retryRequested, retryCount, retried, takeoverCount,
        repairDispatched
        >>

\* Manual retry requested on failed step (proven ended or never dispatched)
RequestRetry ==
    /\ stepStatus = "failed"
    /\ wfStatus \in {"running", "failed"}
    /\ ~releasePending
    /\ ~retryRequested
    /\ ~stopRequested
    /\ attempt < MaxAttempts
    /\ retryCount < MaxRetries
    /\ (workerEndedProven \/ currentDispatch = 0)
    /\ retryRequested' = TRUE
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
        lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag, retryCount,
        retried, takeoverCount, repairDispatched
        >>

\* src/coordinator/run.js: handleRetry clears old success fields, keeps gateFixes (never resets repair quota!)
HandleRetry ==
    /\ retryRequested
    /\ stepStatus = "failed"
    /\ wfStatus \in {"running", "failed"}
    /\ (workerEndedProven \/ currentDispatch = 0)
    /\ oldDispatches' = IF currentDispatch # 0 THEN oldDispatches \cup {currentDispatch} ELSE oldDispatches
    /\ currentDispatch' = 0
    /\ stepStatus' = "pending"
    /\ wfStatus' = "running"
    /\ lockHeld' = FALSE
    /\ window' = "none"
    /\ acceptedFromAttempt' = 0
    /\ acceptedGatePassed' = FALSE
    /\ workerClaimedGate' = FALSE
    /\ gatePassedForAttempt' = 0
    /\ gateTimedOut' = FALSE
    /\ retryRequested' = FALSE
    /\ retryCount' = retryCount + 1
    /\ retried' = TRUE
    /\ repairDispatched' = FALSE
    /\ UNCHANGED <<
        hostSupported, attempt, gatePhase, gateEvalAttempt, lastGateAttempt,
        lastGatePassed, gateFixes, repairCount, releasePending, workerEndedProven,
        stopRequested, stopHandled, stopProvenFlag, takeoverCount
        >>

\* Takeover replay preserves gateFixes & oldDispatches (never resets repair quota)
TakeoverReplay ==
    /\ wfStatus = "running"
    /\ gatePhase = "idle"
    /\ stepStatus \in {"running", "failed"}
    /\ takeoverCount < MaxTakeovers
    /\ takeoverCount' = takeoverCount + 1
    /\ UNCHANGED <<
        hostSupported, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
        lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, repairDispatched
        >>

SettleSucceeded ==
    /\ wfStatus = "running"
    /\ stepStatus = "accepted"
    /\ ~stopRequested
    /\ wfStatus' = "succeeded"
    /\ UNCHANGED <<
        hostSupported, stepStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
        lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

SettleFailed ==
    /\ wfStatus = "running"
    /\ stepStatus = "failed"
    /\ ~releasePending
    /\ ~stopRequested
    /\ ~retryRequested
    /\ wfStatus' = "failed"
    /\ UNCHANGED <<
        hostSupported, stepStatus, attempt, currentDispatch, oldDispatches,
        lockHeld, window, gatePhase, gateEvalAttempt, gatePassedForAttempt,
        lastGateAttempt, lastGatePassed, gateTimedOut, gateFixes, repairCount,
        workerClaimedGate, acceptedFromAttempt, acceptedGatePassed, releasePending,
        workerEndedProven, stopRequested, stopHandled, stopProvenFlag,
        retryRequested, retryCount, retried, takeoverCount, repairDispatched
        >>

\* Genuine terminal state self-loop so TLC deadlock check only flags unintended stuck states
Terminated ==
    /\ wfStatus \in {"succeeded", "failed", "cancelled", "unknown"}
    /\ gatePhase = "idle"
    /\ ~releasePending
    /\ ~retryRequested
    /\ UNCHANGED vars

Next ==
    \/ HostCheckFail
    \/ AcquireAndIntent
    \/ WorkerStartOk
    \/ WorkerDoneStartGate
    \/ GateResolvePass
    \/ GateResolveFail
    \/ GateResolveTimeout
    \/ GateLateCloseAfterTimeout
    \/ CommitGatePass
    \/ HandleGateFailStartRepair
    \/ HandleGateFailFixFailed
    \/ HandleGateFailExhausted
    \/ ReleaseFailedWorkerOk
    \/ ReleaseFailedWorkerBlocked
    \/ RequestStop
    \/ HandleStopPendingOrFailed
    \/ HandleStopActive
    \/ RequestRetry
    \/ HandleRetry
    \/ TakeoverReplay
    \/ SettleSucceeded
    \/ SettleFailed
    \/ Terminated

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ hostSupported \in BOOLEAN
    /\ stepStatus \in StepStatuses
    /\ wfStatus \in WfStatuses
    /\ attempt \in 0..MaxAttempts
    /\ currentDispatch \in 0..MaxAttempts
    /\ oldDispatches \subseteq 1..MaxAttempts
    /\ lockHeld \in BOOLEAN
    /\ window \in Windows
    /\ gatePhase \in GatePhases
    /\ gateFixes \in 0..MaxRepairs
    /\ repairCount \in 0..MaxRepairs
    /\ retryCount \in 0..MaxRetries
    /\ takeoverCount \in 0..MaxTakeovers

V05_1_GatedAcceptanceRequiresPassingGate ==
    stepStatus = "accepted" => (acceptedGatePassed /\ acceptedFromAttempt = attempt /\ gatePassedForAttempt = attempt)

V05_2_WorkerSuccessCannotBypassGate ==
    (workerClaimedGate /\ gatePassedForAttempt # attempt) => stepStatus # "accepted"

V05_3_RepairBound ==
    gateFixes <= 1 /\ repairCount <= 1 /\ gateFixes <= MaxRepairs

V05_4_NoReuseOfOldSuccessOnRetry ==
    (retried /\ stepStatus \in {"pending", "dispatching", "running"}) =>
        (acceptedFromAttempt = 0 /\ ~acceptedGatePassed /\
         (gatePassedForAttempt = 0 \/ (gatePhase = "passed" /\ gatePassedForAttempt = attempt)))

V05_5_UnsupportedHostFailsBeforeDispatch ==
    ~hostSupported => (attempt = 0 /\ ~lockHeld /\ stepStatus \in {"pending", "failed", "cancelled"} /\ wfStatus # "succeeded")

V05_6_NoFalseSuccessOnTimeoutStopRepair ==
    /\ (gateTimedOut /\ lastGateAttempt = attempt) => (stepStatus # "accepted" /\ wfStatus # "succeeded")
    /\ (stopHandled /\ wfStatus \in {"cancelled", "unknown"}) =>
        (wfStatus # "succeeded" /\ (stepStatus = "accepted" => (acceptedGatePassed /\ acceptedFromAttempt = attempt /\ gatePassedForAttempt = attempt)))

NoReleaseDuringRepair ==
    (repairDispatched /\ stepStatus = "running") => window # "released"

====
