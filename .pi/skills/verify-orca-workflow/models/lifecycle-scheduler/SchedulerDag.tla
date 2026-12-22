----------------------------- MODULE SchedulerDag -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Steps, MaxParallel, MaxAttempt

VARIABLES
  dagMode,
  capacity,
  stepStatus,
  stepAttempt,
  stepLive,
  accepted,
  dispatchLog,
  dupDispatch,
  depViolation,
  capViolation

vars == <<
  dagMode, capacity, stepStatus, stepAttempt, stepLive,
  accepted, dispatchLog, dupDispatch, depViolation, capViolation
>>

StepStates == {"pending", "dispatching", "running", "waiting_human", "awaiting_acceptance", "accepted", "failed", "skipped", "cancelled", "unknown"}
TerminalBlocking == {"failed", "skipped", "cancelled"}

DepsOf(mode, s) ==
  IF mode = "chain" THEN
    CASE s = "s1" -> {}
      [] s = "s2" -> {"s1"}
      [] s = "s3" -> {"s2"}
      [] OTHER -> {}
  ELSE
    CASE s = "s1" -> {}
      [] s = "s2" -> {"s1"}
      [] s = "s3" -> {}
      [] OTHER -> {}

(* Transitive closure of dependencies for 3-step finite DAGs *)
HasBlockingDep(mode, st, s) ==
  \E d \in DepsOf(mode, s) :
    st[d] \in TerminalBlocking \/ (\E d2 \in DepsOf(mode, d) : st[d2] \in TerminalBlocking)

UsesCapacity(s) ==
  stepStatus[s] \in {"dispatching", "running"} \/ (stepStatus[s] = "waiting_human" /\ stepLive[s])

ActiveCapacityUsed ==
  Cardinality({s \in Steps : UsesCapacity(s)})

EffectiveLimit ==
  IF capacity < MaxParallel THEN capacity ELSE MaxParallel

AllDepsAccepted(s) ==
  \A d \in DepsOf(dagMode, s) : stepStatus[d] = "accepted" /\ d \in accepted

IsReady(s) ==
  /\ stepStatus[s] = "pending"
  /\ ~HasBlockingDep(dagMode, stepStatus, s)
  /\ AllDepsAccepted(s)
  /\ ActiveCapacityUsed < EffectiveLimit

TypeOK ==
  /\ dagMode \in {"chain", "fan"}
  /\ capacity \in {1, 2}
  /\ stepStatus \in [Steps -> StepStates]
  /\ stepAttempt \in [Steps -> 0..MaxAttempt]
  /\ stepLive \in [Steps -> BOOLEAN]
  /\ accepted \subseteq Steps
  /\ dispatchLog \subseteq (Steps \X (1..MaxAttempt))
  /\ dupDispatch \in BOOLEAN
  /\ depViolation \in BOOLEAN
  /\ capViolation \in BOOLEAN

Init ==
  /\ dagMode \in {"chain", "fan"}
  /\ capacity \in {1, 2}
  /\ stepStatus = [s \in Steps |-> "pending"]
  /\ stepAttempt = [s \in Steps |-> 0]
  /\ stepLive = [s \in Steps |-> TRUE]
  /\ accepted = {}
  /\ dispatchLog = {}
  /\ dupDispatch = FALSE
  /\ depViolation = FALSE
  /\ capViolation = FALSE

HasUnknown ==
  \E s \in Steps : stepStatus[s] = "unknown"

(* run.js main loop: an unknown step settles the workflow before dispatchReadySteps. *)
Dispatch(s) ==
  /\ ~HasUnknown
  /\ IsReady(s)
  /\ stepAttempt[s] < MaxAttempt
  /\ LET nextA == stepAttempt[s] + 1
         pair == <<s, nextA>>
     IN
     /\ dupDispatch' = dupDispatch \/ (pair \in dispatchLog)
     /\ depViolation' = depViolation \/ ~AllDepsAccepted(s)
     /\ capViolation' = capViolation \/ (ActiveCapacityUsed + 1 > EffectiveLimit)
     /\ dispatchLog' = dispatchLog \cup {pair}
     /\ stepAttempt' = [stepAttempt EXCEPT ![s] = nextA]
     /\ stepStatus' = [stepStatus EXCEPT ![s] = "dispatching"]
     /\ stepLive' = [stepLive EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<dagMode, capacity, accepted>>

StartRunning(s) ==
  /\ stepStatus[s] = "dispatching"
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "running"]
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, stepLive, accepted, dispatchLog, dupDispatch, depViolation, capViolation>>

WaitHuman(s, live) ==
  /\ stepStatus[s] = "running"
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "waiting_human"]
  /\ stepLive' = [stepLive EXCEPT ![s] = live]
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, accepted, dispatchLog, dupDispatch, depViolation, capViolation>>

FinishRun(s, nextSt) ==
  /\ stepStatus[s] \in {"running", "waiting_human"}
  /\ nextSt \in {"awaiting_acceptance", "accepted", "failed", "unknown"}
  /\ stepStatus' = [stepStatus EXCEPT ![s] = nextSt]
  /\ stepLive' = [stepLive EXCEPT ![s] = FALSE]
  /\ accepted' = IF nextSt = "accepted" THEN accepted \cup {s} ELSE accepted
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, dispatchLog, dupDispatch, depViolation, capViolation>>

AcceptAwaiting(s) ==
  /\ stepStatus[s] = "awaiting_acceptance"
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "accepted"]
  /\ accepted' = accepted \cup {s}
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, stepLive, dispatchLog, dupDispatch, depViolation, capViolation>>

RejectAwaiting(s) ==
  /\ stepStatus[s] = "awaiting_acceptance"
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "failed"]
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, stepLive, accepted, dispatchLog, dupDispatch, depViolation, capViolation>>

SkipStep(s) ==
  /\ stepStatus[s] \in {"pending", "running", "waiting_human", "awaiting_acceptance", "failed"}
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "skipped"]
  /\ stepLive' = [stepLive EXCEPT ![s] = FALSE]
  /\ accepted' = accepted \ {s}
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, dispatchLog, dupDispatch, depViolation, capViolation>>

RetryStep(s) ==
  /\ stepStatus[s] = "failed"
  /\ stepAttempt[s] < MaxAttempt
  /\ stepStatus' = [stepStatus EXCEPT ![s] = "pending"]
  /\ stepLive' = [stepLive EXCEPT ![s] = FALSE]
  /\ accepted' = accepted \ {s}
  /\ UNCHANGED <<dagMode, capacity, stepAttempt, dispatchLog, dupDispatch, depViolation, capViolation>>

Done ==
  /\ HasUnknown \/ \A s \in Steps :
       \/ stepStatus[s] \in {"accepted", "skipped", "cancelled"}
       \/ (stepStatus[s] = "failed" /\ stepAttempt[s] = MaxAttempt)
       \/ (stepStatus[s] = "pending" /\ HasBlockingDep(dagMode, stepStatus, s))
       \/ (stepStatus[s] = "pending" /\ stepAttempt[s] = MaxAttempt)
  /\ UNCHANGED vars

Next ==
  \/ \E s \in Steps : Dispatch(s)
  \/ \E s \in Steps : StartRunning(s)
  \/ \E s \in Steps : \E live \in BOOLEAN : WaitHuman(s, live)
  \/ \E s \in Steps : \E nextSt \in {"awaiting_acceptance", "accepted", "failed", "unknown"} : FinishRun(s, nextSt)
  \/ \E s \in Steps : AcceptAwaiting(s)
  \/ \E s \in Steps : RejectAwaiting(s)
  \/ \E s \in Steps : SkipStep(s)
  \/ \E s \in Steps : RetryStep(s)
  \/ Done

Spec == Init /\ [][Next]_vars

(* V02.1: Dependencies are all accepted before dispatch. *)
V02_1_DepsSatisfiedBeforeDispatch ==
  ~depViolation

(* V02.2: Active capacity-using steps never exceed min(capacity, MaxParallel). *)
V02_2_CapacityRespected ==
  /\ ~capViolation
  /\ ActiveCapacityUsed <= EffectiveLimit

(* V02.3: Each (stepId, attempt) is dispatched at most once. *)
V02_3_NoDuplicateDispatchPerAttempt ==
  ~dupDispatch

NoDispatchWithUnknown ==
  [][HasUnknown => dispatchLog' = dispatchLog]_vars

(* V02.4: Blocked steps (direct or transitive) are never ready. *)
V02_4_FailurePropagationRespectsDeps ==
  \A s \in Steps :
    (stepStatus[s] = "pending" /\ HasBlockingDep(dagMode, stepStatus, s)) => ~IsReady(s)

(* V02.5: Skip/retry keeps downstream consistent — downstream cannot be ready while dep is skipped or retried/unaccepted. *)
V02_5_SkipRetryDownstreamConsistent ==
  /\ \A s \in Steps :
       (\E d \in DepsOf(dagMode, s) : stepStatus[d] = "skipped") => ~IsReady(s)
  /\ \A s \in Steps :
       (\E d \in DepsOf(dagMode, s) : stepStatus[d] \in {"pending", "dispatching", "running", "waiting_human", "awaiting_acceptance", "failed"}) => ~IsReady(s)

=============================================================================
