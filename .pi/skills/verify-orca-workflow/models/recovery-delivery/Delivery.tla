------------------------------ MODULE Delivery ------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
    Versions,
    MaxCrashes

VARIABLES
    curVer,
    wfStatus,
    resultWritten,
    resultStatus,
    settledEvent,
    coordCrashed,
    stopRequested,
    afterVersion,
    extWatching,
    extSeenLive,
    extNotified,
    deliveryIntent,
    deliveryConfirmed,
    deliveryTailCorrupt,
    deliveryInFlight,
    sendCount,
    sendOutcome,
    crashes

vars == <<
    curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
    afterVersion, extWatching, extSeenLive, extNotified,
    deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
    sendCount, sendOutcome, crashes
>>

WfStatuses == {"running", "stopping", "settled_ok", "settled_fail", "settled_cancelled"}
SendOutcomes == {"none", "ok", "dropped", "threw_before", "threw_after", "crashed_before", "crashed_after"}

IsSettledStatus(s) == s \in {"settled_ok", "settled_fail", "settled_cancelled"}

TypeOK ==
    /\ curVer \in Versions
    /\ wfStatus \in WfStatuses
    /\ resultWritten \in [Versions -> BOOLEAN]
    /\ resultStatus \in [Versions -> {"none", "settled_ok", "settled_fail", "settled_cancelled"}]
    /\ settledEvent \in [Versions -> BOOLEAN]
    /\ coordCrashed \in BOOLEAN
    /\ stopRequested \in BOOLEAN
    /\ afterVersion \in 0..2
    /\ extWatching \in BOOLEAN
    /\ extSeenLive \in BOOLEAN
    /\ extNotified \in [Versions -> BOOLEAN]
    /\ deliveryIntent \in [Versions -> BOOLEAN]
    /\ deliveryConfirmed \in [Versions -> BOOLEAN]
    /\ deliveryTailCorrupt \in [Versions -> BOOLEAN]
    /\ deliveryInFlight \in 0..2
    /\ sendCount \in [Versions -> 0..2]
    /\ sendOutcome \in [Versions -> SendOutcomes]
    /\ crashes \in 0..MaxCrashes

Init ==
    /\ curVer = 1
    /\ wfStatus = "running"
    /\ resultWritten = [v \in Versions |-> FALSE]
    /\ resultStatus = [v \in Versions |-> "none"]
    /\ settledEvent = [v \in Versions |-> FALSE]
    /\ coordCrashed = FALSE
    /\ stopRequested = FALSE
    /\ afterVersion = 0
    /\ extWatching = TRUE
    /\ extSeenLive = TRUE
    /\ extNotified = [v \in Versions |-> FALSE]
    /\ deliveryIntent = [v \in Versions |-> FALSE]
    /\ deliveryConfirmed = [v \in Versions |-> FALSE]
    /\ deliveryTailCorrupt = [v \in Versions |-> FALSE]
    /\ deliveryInFlight = 0
    /\ sendCount = [v \in Versions |-> 0]
    /\ sendOutcome = [v \in Versions |-> "none"]
    /\ crashes = 0

\* --- Coordinator settlement & stop & recovery (run.js) ---

RequestStop ==
    /\ ~coordCrashed
    /\ wfStatus = "running"
    /\ ~resultWritten[curVer]
    /\ wfStatus' = "stopping"
    /\ stopRequested' = TRUE
    /\ UNCHANGED <<
        curVer, resultWritten, resultStatus, settledEvent, coordCrashed, afterVersion,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

WriteResult(target) ==
    /\ ~coordCrashed
    /\ wfStatus \in {"running", "stopping"}
    /\ ~resultWritten[curVer]
    /\ (stopRequested => target = "settled_cancelled")
    /\ (~stopRequested => target \in {"settled_ok", "settled_fail"})
    /\ (target = "settled_fail" => curVer = 1)
    /\ resultWritten' = [resultWritten EXCEPT ![curVer] = TRUE]
    /\ resultStatus' = [resultStatus EXCEPT ![curVer] = target]
    /\ UNCHANGED <<
        curVer, wfStatus, settledEvent, coordCrashed, stopRequested, afterVersion,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

CrashCoordBeforeSnapshot ==
    /\ ~coordCrashed
    /\ crashes < MaxCrashes
    /\ resultWritten[curVer]
    /\ ~IsSettledStatus(wfStatus)
    /\ coordCrashed' = TRUE
    /\ crashes' = crashes + 1
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, stopRequested, afterVersion,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome >>

RecoverCoord ==
    /\ coordCrashed
    /\ coordCrashed' = FALSE
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, stopRequested, afterVersion,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

AppendSettledEvent ==
    /\ ~coordCrashed
    /\ resultWritten[curVer]
    /\ ~settledEvent[curVer]
    /\ settledEvent' = [settledEvent EXCEPT ![curVer] = TRUE]
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, coordCrashed, stopRequested, afterVersion,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

WriteSettledSnapshot ==
    /\ ~coordCrashed
    /\ resultWritten[curVer]
    /\ settledEvent[curVer]
    /\ ~IsSettledStatus(wfStatus)
    /\ wfStatus' = resultStatus[curVer]
    /\ UNCHANGED <<
        curVer, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested, afterVersion,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

\* Retry v1 -> v2 (recovery/retry vs delivery race guarded by afterVersion)
RetryFromFailed ==
    /\ ~coordCrashed
    /\ curVer = 1
    /\ wfStatus = "settled_fail"
    /\ ~stopRequested
    /\ curVer' = 2
    /\ wfStatus' = "running"
    /\ afterVersion' = 1
    /\ extWatching' = TRUE
    /\ extSeenLive' = TRUE
    /\ UNCHANGED <<
        resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

\* --- Pi Extension (extension.js) ---

ExtClearAfterVersion ==
    /\ afterVersion > 0
    /\ (~IsSettledStatus(wfStatus) \/ curVer > afterVersion)
    /\ afterVersion' = 0
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
        extWatching, extSeenLive, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

ExtReload ==
    /\ deliveryInFlight = 0
    /\ extWatching
    /\ extSeenLive
    /\ extSeenLive' = FALSE
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
        afterVersion, extWatching, extNotified,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

ExtReloadNotifySettled ==
    /\ extWatching
    /\ ~extSeenLive
    /\ IsSettledStatus(wfStatus)
    /\ resultWritten[curVer]
    /\ (afterVersion = 0 \/ curVer > afterVersion)
    /\ extNotified' = [extNotified EXCEPT ![curVer] =
        IF deliveryConfirmed[curVer] THEN @ ELSE TRUE]
    /\ extWatching' = FALSE
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
        afterVersion, extSeenLive,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

\* --- Delivery (delivery.js) ---

DeliverStartIntent ==
    /\ extWatching
    /\ extSeenLive
    /\ IsSettledStatus(wfStatus)
    /\ resultWritten[curVer]
    /\ (afterVersion = 0 \/ curVer > afterVersion)
    /\ deliveryInFlight = 0
    /\ ~deliveryIntent[curVer]
    /\ ~deliveryConfirmed[curVer]
    /\ deliveryIntent' = [deliveryIntent EXCEPT ![curVer] = TRUE]
    /\ deliveryInFlight' = curVer
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
        afterVersion, extWatching, extSeenLive, extNotified,
        deliveryConfirmed, deliveryTailCorrupt, sendCount, sendOutcome, crashes >>

DeliverSendOk ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "none"
        /\ sendCount' = [sendCount EXCEPT ![v] = @ + 1]
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "ok"]
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extWatching, extSeenLive, extNotified,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight, crashes >>

DeliverSendThrowBefore ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "none"
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "threw_before"]
        /\ deliveryInFlight' = 0
        /\ extNotified' = [extNotified EXCEPT ![v] = TRUE]
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, sendCount, crashes >>

DeliverSendThrowAfter ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "none"
        /\ sendCount' = [sendCount EXCEPT ![v] = @ + 1]
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "threw_after"]
        /\ deliveryInFlight' = 0
        /\ extNotified' = [extNotified EXCEPT ![v] = TRUE]
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, crashes >>

DeliverCrashBeforeSend ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "none"
        /\ crashes < MaxCrashes
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "crashed_before"]
        /\ deliveryInFlight' = 0
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ extNotified' = [extNotified EXCEPT ![v] = TRUE]
        /\ crashes' = crashes + 1
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, sendCount >>

DeliverCrashAfterSend ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "none"
        /\ crashes < MaxCrashes
        /\ sendCount' = [sendCount EXCEPT ![v] = @ + 1]
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "crashed_after"]
        /\ deliveryInFlight' = 0
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ extNotified' = [extNotified EXCEPT ![v] = TRUE]
        /\ crashes' = crashes + 1
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt >>

\* sendMessage only queues ("ok"). message_end confirms, even after the wait for it ended.
DeliverConfirmReceipt ==
    \E v \in Versions :
        /\ sendOutcome[v] = "ok"
        /\ ~deliveryConfirmed[v]
        /\ ~deliveryTailCorrupt[v]
        /\ deliveryConfirmed' = [deliveryConfirmed EXCEPT ![v] = TRUE]
        /\ deliveryInFlight' = IF deliveryInFlight = v THEN 0 ELSE deliveryInFlight
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive, extNotified,
            deliveryIntent, deliveryTailCorrupt, sendCount, sendOutcome, crashes >>

\* Esc empties the queue: agent_settled finds Pi idle and shows the retrieval notice
DeliverQueueDropped ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "ok"
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "dropped"]
        /\ deliveryInFlight' = 0
        /\ extNotified' = [extNotified EXCEPT ![v] = TRUE]
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, sendCount, crashes >>

\* Pi exits while the message is queued: the next session_start reads intent only
DeliverQuitWhileQueued ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "ok"
        /\ crashes < MaxCrashes
        /\ sendOutcome' = [sendOutcome EXCEPT ![v] = "dropped"]
        /\ deliveryInFlight' = 0
        /\ extSeenLive' = FALSE
        /\ extWatching' = TRUE
        /\ crashes' = crashes + 1
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extNotified,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, sendCount >>

\* Idle tick before message_end warns, or a newer version supersedes the wait; the message stays queued
DeliverStopWaiting ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "ok"
        /\ deliveryInFlight' = 0
        /\ extNotified' = [extNotified EXCEPT ![v] = (@ \/ v = curVer)]
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, sendCount, sendOutcome, crashes >>

DeliverTruncateDeliveredReceipt ==
    \E v \in Versions :
        /\ deliveryInFlight = v
        /\ sendOutcome[v] = "ok"
        /\ crashes < MaxCrashes
        /\ deliveryTailCorrupt' = [deliveryTailCorrupt EXCEPT ![v] = TRUE]
        /\ deliveryInFlight' = 0
        /\ extWatching' = IF v = curVer THEN FALSE ELSE extWatching
        /\ extNotified' = [extNotified EXCEPT ![v] = TRUE]
        /\ crashes' = crashes + 1
        /\ UNCHANGED <<
            curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
            afterVersion, extSeenLive,
            deliveryIntent, deliveryConfirmed, sendCount, sendOutcome >>

\* Re-invocation of deliverResult after already confirmed or unconfirmed is a no-op
DeliverCheckSkip ==
    /\ extSeenLive
    /\ IsSettledStatus(wfStatus)
    /\ resultWritten[curVer]
    /\ deliveryInFlight = 0
    /\ (deliveryConfirmed[curVer] \/ deliveryIntent[curVer])
    /\ extWatching' = FALSE
    /\ extNotified' = [extNotified EXCEPT ![curVer] = (@ \/ ~deliveryConfirmed[curVer])]
    /\ UNCHANGED <<
        curVer, wfStatus, resultWritten, resultStatus, settledEvent, coordCrashed, stopRequested,
        afterVersion, extSeenLive,
        deliveryIntent, deliveryConfirmed, deliveryTailCorrupt, deliveryInFlight,
        sendCount, sendOutcome, crashes >>

DoneStutter ==
    /\ ~coordCrashed
    /\ IsSettledStatus(wfStatus)
    /\ settledEvent[curVer]
    /\ deliveryInFlight = 0
    /\ ~extWatching
    /\ (curVer = 2 \/ wfStatus # "settled_fail" \/ stopRequested)
    /\ UNCHANGED vars

Next ==
    \/ RequestStop
    \/ CrashCoordBeforeSnapshot
    \/ RecoverCoord
    \/ AppendSettledEvent
    \/ WriteSettledSnapshot
    \/ RetryFromFailed
    \/ ExtClearAfterVersion
    \/ ExtReload
    \/ ExtReloadNotifySettled
    \/ DeliverStartIntent
    \/ DeliverSendOk
    \/ DeliverSendThrowBefore
    \/ DeliverSendThrowAfter
    \/ DeliverCrashBeforeSend
    \/ DeliverCrashAfterSend
    \/ DeliverConfirmReceipt
    \/ DeliverQueueDropped
    \/ DeliverQuitWhileQueued
    \/ DeliverStopWaiting
    \/ DeliverTruncateDeliveredReceipt
    \/ DeliverCheckSkip
    \/ DoneStutter
    \/ \E t \in {"settled_ok", "settled_fail", "settled_cancelled"} : WriteResult(t)

Spec == Init /\ [][Next]_vars

\* --- Safety Properties (V08.1 - V08.3) ---

V08_1_NoDeliveryBeforeSettlement ==
    \A v \in Versions :
        sendCount[v] > 0 =>
            (resultWritten[v] /\ settledEvent[v] /\ (v < curVer \/ IsSettledStatus(wfStatus)))

V08_2_ConfirmedNeverRedelivered ==
    \A v \in Versions : sendCount[v] <= 1

V08_3_InterruptedNeverFalselyConfirmed ==
    \A v \in Versions :
        deliveryConfirmed[v] =>
            (sendOutcome[v] = "ok" /\ sendCount[v] = 1 /\ ~deliveryTailCorrupt[v])

DroppedResultIsAnnounced ==
    sendOutcome[curVer] = "dropped" => (extNotified[curVer] \/ extWatching)

=============================================================================
