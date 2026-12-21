---- MODULE ControlRace ----
EXTENDS Naturals, FiniteSets

Slots == {1, 2}
ReqIds == {"r1", "r2"}
Scenarios == {"accept_reject", "stop_retry_skip", "reply_question", "stale_attempt_msg", "dup_req_id"}
StepStatuses == {"pending", "running", "waiting_human", "awaiting_acceptance", "accepted", "failed", "skipped", "cancelled"}
WfStatuses == {"running", "cancelled", "unknown", "failed", "succeeded"}

VARIABLES
    scenario,
    stepStatus,
    wfStatus,
    attempt,
    currentDispatch,
    oldDispatches,
    questionId,
    workerEndedProven,
    stopProvenOk,
    paused,
    reqId,
    reqAction,
    reqTargetAttempt,
    reqTargetQuestion,
    eventWritten,
    pendingOutcome,
    receiptWritten,
    receiptOutcome,
    handledReqIds,
    appliedEventsByReqId,
    receiptsByReqId,
    takeoverDone,
    questionRotated,
    staleMsgDelivered,
    staleMsgApplied,
    repliedQuestionId,
    questionAtReply,
    repliedWhenWaiting,
    unprovenStopClaimedCancelled,
    terminalResurrected

metaVars == <<scenario, reqId, reqAction, reqTargetAttempt, reqTargetQuestion, workerEndedProven, stopProvenOk>>
auditVars == <<takeoverDone, questionRotated, staleMsgDelivered, staleMsgApplied, repliedQuestionId, questionAtReply, repliedWhenWaiting, unprovenStopClaimedCancelled, terminalResurrected>>
vars == <<
    scenario, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches,
    questionId, workerEndedProven, stopProvenOk, paused,
    reqId, reqAction, reqTargetAttempt, reqTargetQuestion,
    eventWritten, pendingOutcome, receiptWritten, receiptOutcome,
    handledReqIds, appliedEventsByReqId, receiptsByReqId,
    takeoverDone, questionRotated, staleMsgDelivered, staleMsgApplied,
    repliedQuestionId, questionAtReply, repliedWhenWaiting,
    unprovenStopClaimedCancelled, terminalResurrected
>>

Init ==
    /\ scenario \in Scenarios
    /\ wfStatus = "running"
    /\ takeoverDone = FALSE
    /\ questionRotated = FALSE
    /\ staleMsgDelivered = FALSE
    /\ staleMsgApplied = FALSE
    /\ repliedQuestionId = 0
    /\ questionAtReply = 0
    /\ repliedWhenWaiting = FALSE
    /\ unprovenStopClaimedCancelled = FALSE
    /\ terminalResurrected = FALSE
    /\ eventWritten = [s \in Slots |-> FALSE]
    /\ pendingOutcome = [s \in Slots |-> "none"]
    /\ receiptWritten = [s \in Slots |-> FALSE]
    /\ receiptOutcome = [s \in Slots |-> "none"]
    /\ handledReqIds = {}
    /\ appliedEventsByReqId = [r \in ReqIds |-> 0]
    /\ receiptsByReqId = [r \in ReqIds |-> 0]
    /\ stopProvenOk \in {TRUE, FALSE}
    /\ workerEndedProven \in {TRUE, FALSE}
    /\ paused = FALSE
    /\ CASE scenario = "accept_reject" ->
            /\ stepStatus = "awaiting_acceptance"
            /\ attempt = 1
            /\ currentDispatch = 1
            /\ oldDispatches = {}
            /\ questionId = 0
            /\ reqId = [s \in Slots |-> IF s = 1 THEN "r1" ELSE "r2"]
            /\ reqAction = [s \in Slots |-> IF s = 1 THEN "accept" ELSE "reject"]
            /\ reqTargetAttempt = [s \in Slots |-> 1]
            /\ reqTargetQuestion = [s \in Slots |-> 0]
       [] scenario = "stop_retry_skip" ->
            /\ stepStatus = "failed"
            /\ attempt = 1
            /\ currentDispatch = 1
            /\ oldDispatches = {}
            /\ questionId = 0
            /\ reqId = [s \in Slots |-> IF s = 1 THEN "r1" ELSE "r2"]
            /\ reqAction \in {
                [s \in Slots |-> IF s = 1 THEN "stop" ELSE "retry"],
                [s \in Slots |-> IF s = 1 THEN "stop" ELSE "skip"],
                [s \in Slots |-> IF s = 1 THEN "retry" ELSE "skip"]
               }
            /\ reqTargetAttempt = [s \in Slots |-> 1]
            /\ reqTargetQuestion = [s \in Slots |-> 0]
       [] scenario = "reply_question" ->
            /\ stepStatus = "waiting_human"
            /\ attempt = 1
            /\ currentDispatch = 1
            /\ oldDispatches = {}
            /\ questionId = 1
            /\ reqId = [s \in Slots |-> IF s = 1 THEN "r1" ELSE "r2"]
            /\ reqAction = [s \in Slots |-> IF s = 1 THEN "reply_q1" ELSE "reply_q2"]
            /\ reqTargetAttempt = [s \in Slots |-> 1]
            /\ reqTargetQuestion = [s \in Slots |-> IF s = 1 THEN 1 ELSE 2]
       [] scenario = "stale_attempt_msg" ->
            /\ stepStatus = "running"
            /\ attempt = 2
            /\ currentDispatch = 2
            /\ oldDispatches = {1}
            /\ questionId = 0
            /\ reqId = [s \in Slots |-> IF s = 1 THEN "r1" ELSE "r2"]
            /\ reqAction = [s \in Slots |-> IF s = 1 THEN "skip" ELSE "stop"]
            /\ reqTargetAttempt = [s \in Slots |-> 2]
            /\ reqTargetQuestion = [s \in Slots |-> 0]
       [] scenario = "dup_req_id" ->
            /\ stepStatus = "running"
            /\ attempt = 1
            /\ currentDispatch = 1
            /\ oldDispatches = {}
            /\ questionId = 0
            /\ reqId = [s \in Slots |-> "r1"]
            /\ reqAction = [s \in Slots |-> "pause"]
            /\ reqTargetAttempt = [s \in Slots |-> 1]
            /\ reqTargetQuestion = [s \in Slots |-> 0]

\* Persist any pending receipt (control-receipts.jsonl boundary)
PersistReceipt(s) ==
    /\ pendingOutcome[s] # "none"
    /\ ~receiptWritten[s]
    /\ receiptWritten' = [receiptWritten EXCEPT ![s] = TRUE]
    /\ receiptOutcome' = [receiptOutcome EXCEPT ![s] = pendingOutcome[s]]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "none"]
    /\ IF reqId[s] \in handledReqIds
       THEN /\ UNCHANGED <<handledReqIds, receiptsByReqId>>
       ELSE /\ handledReqIds' = handledReqIds \cup {reqId[s]}
            /\ receiptsByReqId' = [receiptsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, eventWritten, appliedEventsByReqId>>

\* Takeover crash recovery between journal append (eventWritten) and receipt append (control-receipts.jsonl)
TakeoverRestoreReceipt(s) ==
    /\ ~takeoverDone
    /\ eventWritten[s]
    /\ pendingOutcome[s] # "none"
    /\ ~receiptWritten[s]
    /\ takeoverDone' = TRUE
    /\ receiptWritten' = [receiptWritten EXCEPT ![s] = TRUE]
    /\ receiptOutcome' = [receiptOutcome EXCEPT ![s] = pendingOutcome[s]]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "none"]
    /\ IF reqId[s] \in handledReqIds
       THEN /\ UNCHANGED <<handledReqIds, receiptsByReqId>>
       ELSE /\ handledReqIds' = handledReqIds \cup {reqId[s]}
            /\ receiptsByReqId' = [receiptsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, eventWritten, appliedEventsByReqId, questionRotated, staleMsgDelivered, staleMsgApplied, repliedQuestionId, questionAtReply, repliedWhenWaiting, unprovenStopClaimedCancelled, terminalResurrected>>

\* src/coordinator/run.js: handleMessages question rotation (q1 -> q2 while waiting_human)
QuestionRotate ==
    /\ scenario = "reply_question"
    /\ ~questionRotated
    /\ stepStatus = "waiting_human"
    /\ questionId = 1
    /\ wfStatus = "running"
    /\ questionId' = 2
    /\ questionRotated' = TRUE
    /\ UNCHANGED <<metaVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, paused, eventWritten, pendingOutcome, receiptWritten, receiptOutcome, handledReqIds, appliedEventsByReqId, receiptsByReqId, takeoverDone, staleMsgDelivered, staleMsgApplied, repliedQuestionId, questionAtReply, repliedWhenWaiting, unprovenStopClaimedCancelled, terminalResurrected>>

\* src/coordinator/run.js: handleMessages rejects stale dispatchId in oldDispatches
DeliverOldAttemptMessage ==
    /\ scenario = "stale_attempt_msg"
    /\ ~staleMsgDelivered
    /\ 1 \in oldDispatches
    /\ staleMsgDelivered' = TRUE
    /\ staleMsgApplied' = (1 = currentDispatch)
    /\ UNCHANGED <<metaVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, eventWritten, pendingOutcome, receiptWritten, receiptOutcome, handledReqIds, appliedEventsByReqId, receiptsByReqId, takeoverDone, questionRotated, repliedQuestionId, questionAtReply, repliedWhenWaiting, unprovenStopClaimedCancelled, terminalResurrected>>

RejectPending(s) ==
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "rejected"]
    /\ UNCHANGED <<metaVars, auditVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, eventWritten, receiptWritten, receiptOutcome, handledReqIds, appliedEventsByReqId, receiptsByReqId>>

\* Duplicate already-handled requestId is deduplicated without reapplying side effects
SkipDuplicate(s) ==
    /\ pendingOutcome[s] = "none"
    /\ ~receiptWritten[s]
    /\ \A t \in Slots : pendingOutcome[t] = "none"
    /\ reqId[s] \in handledReqIds
    /\ receiptWritten' = [receiptWritten EXCEPT ![s] = TRUE]
    /\ receiptOutcome' = [receiptOutcome EXCEPT ![s] = "rejected"]
    /\ UNCHANGED <<metaVars, auditVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, eventWritten, pendingOutcome, handledReqIds, appliedEventsByReqId, receiptsByReqId>>

ApplyAccept(s) ==
    /\ reqAction[s] = "accept"
    /\ wfStatus = "running"
    /\ stepStatus = "awaiting_acceptance"
    /\ reqTargetAttempt[s] = attempt
    /\ stepStatus' = "accepted"
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId>>

ApplyReject(s) ==
    /\ reqAction[s] = "reject"
    /\ wfStatus = "running"
    /\ stepStatus = "awaiting_acceptance"
    /\ reqTargetAttempt[s] = attempt
    /\ stepStatus' = "failed"
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId>>

ApplyReply(s) ==
    /\ reqAction[s] \in {"reply_q1", "reply_q2"}
    /\ wfStatus = "running"
    /\ stepStatus = "waiting_human"
    /\ reqTargetAttempt[s] = attempt
    /\ questionId # 0
    /\ reqTargetQuestion[s] = questionId
    /\ repliedQuestionId' = reqTargetQuestion[s]
    /\ questionAtReply' = questionId
    /\ repliedWhenWaiting' = TRUE
    /\ questionId' = 0
    /\ stepStatus' = "running"
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, wfStatus, attempt, currentDispatch, oldDispatches, paused, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId, takeoverDone, questionRotated, staleMsgDelivered, staleMsgApplied, unprovenStopClaimedCancelled, terminalResurrected>>

ApplyStop(s) ==
    /\ reqAction[s] = "stop"
    /\ wfStatus = "running"
    /\ IF stepStatus \in {"running", "waiting_human"}
       THEN IF stopProvenOk
            THEN /\ stepStatus' = "cancelled"
                 /\ wfStatus' = "cancelled"
            ELSE /\ wfStatus' = "unknown"
                 /\ UNCHANGED stepStatus
       ELSE /\ wfStatus' = "cancelled"
            /\ stepStatus' = IF stepStatus = "pending" THEN "cancelled" ELSE stepStatus
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, attempt, currentDispatch, oldDispatches, questionId, paused, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId>>

ApplyRetry(s) ==
    /\ reqAction[s] = "retry"
    /\ wfStatus = "running"
    /\ stepStatus = "failed"
    /\ reqTargetAttempt[s] = attempt
    /\ workerEndedProven
    /\ stepStatus' = "pending"
    /\ oldDispatches' = oldDispatches \cup {currentDispatch}
    /\ currentDispatch' = 0
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, wfStatus, attempt, questionId, paused, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId>>

ApplySkip(s) ==
    /\ reqAction[s] = "skip"
    /\ wfStatus = "running"
    /\ reqTargetAttempt[s] = attempt
    /\ (stepStatus \in {"pending", "failed"} \/ (stepStatus = "running" /\ stopProvenOk))
    /\ stepStatus' = "skipped"
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, wfStatus, attempt, currentDispatch, oldDispatches, questionId, paused, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId>>

ApplyPause(s) ==
    /\ reqAction[s] = "pause"
    /\ wfStatus = "running"
    /\ paused' = TRUE
    /\ eventWritten' = [eventWritten EXCEPT ![s] = TRUE]
    /\ pendingOutcome' = [pendingOutcome EXCEPT ![s] = "applied"]
    /\ appliedEventsByReqId' = [appliedEventsByReqId EXCEPT ![reqId[s]] = @ + 1]
    /\ UNCHANGED <<metaVars, auditVars, stepStatus, wfStatus, attempt, currentDispatch, oldDispatches, questionId, receiptWritten, receiptOutcome, handledReqIds, receiptsByReqId>>

HandleSlotReject(s) ==
    /\ pendingOutcome[s] = "none"
    /\ ~receiptWritten[s]
    /\ \A t \in Slots : pendingOutcome[t] = "none"
    /\ reqId[s] \notin handledReqIds
    /\ \/ wfStatus # "running"
       \/ (reqAction[s] = "accept" /\ ~(stepStatus = "awaiting_acceptance" /\ reqTargetAttempt[s] = attempt))
       \/ (reqAction[s] = "reject" /\ ~(stepStatus = "awaiting_acceptance" /\ reqTargetAttempt[s] = attempt))
       \/ (reqAction[s] \in {"reply_q1", "reply_q2"} /\ ~(stepStatus = "waiting_human" /\ reqTargetAttempt[s] = attempt /\ questionId # 0 /\ reqTargetQuestion[s] = questionId))
       \/ (reqAction[s] = "retry" /\ ~(stepStatus = "failed" /\ reqTargetAttempt[s] = attempt /\ workerEndedProven))
       \/ (reqAction[s] = "skip" /\ ~(reqTargetAttempt[s] = attempt /\ (stepStatus \in {"pending", "failed"} \/ (stepStatus = "running" /\ stopProvenOk))))
    /\ RejectPending(s)

HandleSlotApply(s) ==
    /\ pendingOutcome[s] = "none"
    /\ ~receiptWritten[s]
    /\ \A t \in Slots : pendingOutcome[t] = "none"
    /\ reqId[s] \notin handledReqIds
    /\ \/ ApplyAccept(s)
       \/ ApplyReject(s)
       \/ ApplyReply(s)
       \/ ApplyStop(s)
       \/ ApplyRetry(s)
       \/ ApplySkip(s)
       \/ ApplyPause(s)

Terminated ==
    /\ \A s \in Slots : receiptWritten[s] /\ pendingOutcome[s] = "none"
    /\ (scenario = "stale_attempt_msg" => staleMsgDelivered)
    /\ UNCHANGED vars

Next ==
    \/ \E s \in Slots : SkipDuplicate(s)
    \/ \E s \in Slots : HandleSlotApply(s)
    \/ \E s \in Slots : HandleSlotReject(s)
    \/ \E s \in Slots : PersistReceipt(s)
    \/ \E s \in Slots : TakeoverRestoreReceipt(s)
    \/ QuestionRotate
    \/ DeliverOldAttemptMessage
    \/ Terminated

Spec == Init /\ [][Next]_vars

AppliedCount == Cardinality({s \in Slots : receiptOutcome[s] = "applied"})
RejectedCount == Cardinality({s \in Slots : receiptOutcome[s] = "rejected"})

TypeOK ==
    /\ scenario \in Scenarios
    /\ stepStatus \in StepStatuses
    /\ wfStatus \in WfStatuses
    /\ attempt \in 0..2
    /\ currentDispatch \in 0..2
    /\ oldDispatches \subseteq {1, 2}
    /\ questionId \in 0..2

V06_1_NoDuplicateControlSideEffects ==
    \A r \in ReqIds : appliedEventsByReqId[r] <= 1 /\ receiptsByReqId[r] <= 1

V06_2_StaleAttemptMessagesIsolated ==
    ~staleMsgApplied

V06_3_ReplyMatchesPendingQuestion ==
    repliedQuestionId # 0 => (repliedQuestionId = questionAtReply /\ questionAtReply # 0 /\ repliedWhenWaiting)

V06_4_AcceptRejectRaceOneOutcome ==
    (scenario = "accept_reject" /\ receiptWritten[1] /\ receiptWritten[2]) =>
        (AppliedCount = 1 /\ RejectedCount = 1 /\ stepStatus \in {"accepted", "failed"})

V06_5_StopRetrySkipRaceLegal ==
    /\ ~unprovenStopClaimedCancelled
    /\ ~terminalResurrected
    /\ ((scenario = "stop_retry_skip" /\ wfStatus = "unknown") =>
        (stepStatus # "accepted" /\ stepStatus # "cancelled"))
    /\ ((scenario = "stale_attempt_msg" /\ ~stopProvenOk /\ reqAction[1] = "skip") =>
        receiptOutcome[1] # "applied")

====
