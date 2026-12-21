---------------------------- MODULE V03WriteLock ----------------------------
EXTENDS Naturals, TLC

CONSTANTS NULL

Workflows == {"w1", "w2"}
Owners == {"c1", "c2", "tk"}
Workers == {"wk1", "wk2", "wk3"}
Paths == {"dir", "dir/a", "other"}

Overlap(p, q) ==
  \/ p = q
  \/ (p = "dir" /\ q = "dir/a")
  \/ (p = "dir/a" /\ q = "dir")

VARIABLES
  w2Path,
  mutexOwner,
  locks,
  wfOwner,
  wfStatus,
  wfAttempt,
  wfWorker,
  wfSeq,
  workerLive,
  stopReq,
  tkUsed,
  reclaim,
  badNonOwnerUnlock,
  badReclaimWhileLive,
  badStaleRelease

vars == <<
  w2Path, mutexOwner, locks, wfOwner, wfStatus, wfAttempt, wfWorker,
  wfSeq, workerLive, stopReq, tkUsed, reclaim,
  badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease
>>

TypeOK ==
  /\ w2Path \in Paths
  /\ mutexOwner \in Workflows \cup {NULL}
  /\ locks \in [Workflows -> [
       held: BOOLEAN,
       owner: Owners \cup {NULL},
       attempt: 0..2,
       worker: Workers \cup {NULL},
       path: Paths
     ]]
  /\ wfOwner \in [Workflows -> Owners \cup {NULL}]
  /\ wfStatus \in [Workflows -> {"running", "pending", "failed", "accepted", "cancelled", "unknown"}]
  /\ wfAttempt \in [Workflows -> 0..2]
  /\ wfWorker \in [Workflows -> Workers \cup {NULL}]
  /\ wfSeq \in [Workflows -> 0..4]
  /\ workerLive \in [Workers -> {"idle", "live", "exited", "uncertain"}]
  /\ stopReq \in BOOLEAN
  /\ tkUsed \in BOOLEAN
  /\ reclaim \in [
       phase: {"idle", "proving", "claimed"},
       target: Workflows \cup {NULL},
       snapSeq: 0..4,
       snapAttempt: 0..2,
       snapWorker: Workers \cup {NULL},
       provenEnded: BOOLEAN
     ]
  /\ badNonOwnerUnlock \in BOOLEAN
  /\ badReclaimWhileLive \in BOOLEAN
  /\ badStaleRelease \in BOOLEAN

Init ==
  /\ w2Path \in Paths
  /\ mutexOwner = NULL
  /\ locks = [w \in Workflows |->
       IF w = "w1"
       THEN [held |-> TRUE, owner |-> "c1", attempt |-> 1, worker |-> "wk1", path |-> "dir"]
       ELSE [held |-> FALSE, owner |-> NULL, attempt |-> 0, worker |-> NULL, path |-> w2Path]]
  /\ wfOwner = [w \in Workflows |-> IF w = "w1" THEN "c1" ELSE "c2"]
  /\ wfStatus = [w \in Workflows |-> IF w = "w1" THEN "running" ELSE "pending"]
  /\ wfAttempt = [w \in Workflows |-> IF w = "w1" THEN 1 ELSE 0]
  /\ wfWorker = [w \in Workflows |-> IF w = "w1" THEN "wk1" ELSE NULL]
  /\ wfSeq = [w \in Workflows |-> 1]
  /\ workerLive = [wk \in Workers |-> IF wk = "wk1" THEN "live" ELSE "idle"]
  /\ stopReq = FALSE
  /\ tkUsed = FALSE
  /\ reclaim = [
       phase |-> "idle",
       target |-> NULL,
       snapSeq |-> 0,
       snapAttempt |-> 0,
       snapWorker |-> NULL,
       provenEnded |-> FALSE
     ]
  /\ badNonOwnerUnlock = FALSE
  /\ badReclaimWhileLive = FALSE
  /\ badStaleRelease = FALSE

HasOverlappingLock(w, p) ==
  \E other \in Workflows :
    other # w /\ locks[other].held /\ Overlap(locks[other].path, p)

\* Worker finishes execution (live -> exited)
WorkerExit(wk) ==
  /\ workerLive[wk] = "live"
  /\ workerLive' = [workerLive EXCEPT ![wk] = "exited"]
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfOwner, wfStatus, wfAttempt, wfWorker,
                 wfSeq, stopReq, tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* w1 owner receives worker_done (accepted) while running: releases lock under its own owner
W1WorkerDoneAccepted ==
  /\ wfStatus["w1"] = "running"
  /\ wfOwner["w1"] \in {"c1", "tk"}
  /\ mutexOwner = NULL
  /\ locks["w1"].held
  /\ locks["w1"].owner = wfOwner["w1"]
  /\ workerLive[wfWorker["w1"]] = "exited"
  /\ wfStatus' = [wfStatus EXCEPT !["w1"] = "accepted"]
  /\ locks' = [locks EXCEPT !["w1"] = [held |-> FALSE, owner |-> NULL, attempt |-> 0, worker |-> NULL, path |-> "dir"]]
  /\ wfSeq' = [wfSeq EXCEPT !["w1"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ UNCHANGED <<w2Path, mutexOwner, wfOwner, wfAttempt, wfWorker, workerLive, stopReq,
                 tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* w1 worker fails (or gate fails) leaving lock held until worker is proven ended
W1WorkerDoneFailed ==
  /\ wfStatus["w1"] = "running"
  /\ wfOwner["w1"] \in {"c1", "tk"}
  /\ wfStatus' = [wfStatus EXCEPT !["w1"] = "failed"]
  /\ wfSeq' = [wfSeq EXCEPT !["w1"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfOwner, wfAttempt, wfWorker, workerLive, stopReq,
                 tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* w1 coordinator exits after failure, releasing owner.json while lock stays held
W1OwnerExitsAfterFail ==
  /\ wfStatus["w1"] = "failed"
  /\ wfOwner["w1"] \in {"c1", "tk"}
  /\ wfOwner' = [wfOwner EXCEPT !["w1"] = NULL]
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfStatus, wfAttempt, wfWorker, wfSeq, workerLive,
                 stopReq, tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* User requests stop on w1 (races with worker_done)
W1RequestStop ==
  /\ wfStatus["w1"] = "running"
  /\ ~stopReq
  /\ stopReq' = TRUE
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfOwner, wfStatus, wfAttempt, wfWorker, wfSeq,
                 workerLive, tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Stop proven (closed_agent_terminal): marks worker exited, cancels w1, releases lock
W1StopProven ==
  /\ wfStatus["w1"] = "running"
  /\ stopReq
  /\ wfOwner["w1"] \in {"c1", "tk"}
  /\ mutexOwner = NULL
  /\ locks["w1"].held
  /\ locks["w1"].owner = wfOwner["w1"]
  /\ wfStatus' = [wfStatus EXCEPT !["w1"] = "cancelled"]
  /\ workerLive' = [workerLive EXCEPT ![wfWorker["w1"]] = "exited"]
  /\ locks' = [locks EXCEPT !["w1"] = [held |-> FALSE, owner |-> NULL, attempt |-> 0, worker |-> NULL, path |-> "dir"]]
  /\ wfSeq' = [wfSeq EXCEPT !["w1"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ stopReq' = FALSE
  /\ UNCHANGED <<w2Path, mutexOwner, wfOwner, wfAttempt, wfWorker, tkUsed, reclaim,
                 badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Stop unproven: worker becomes uncertain, w1 settles unknown keeping lock held (fail-closed)
W1StopUnproven ==
  /\ wfStatus["w1"] = "running"
  /\ stopReq
  /\ wfOwner["w1"] \in {"c1", "tk"}
  /\ wfStatus' = [wfStatus EXCEPT !["w1"] = "unknown"]
  /\ workerLive' = [workerLive EXCEPT ![wfWorker["w1"]] = "uncertain"]
  /\ wfSeq' = [wfSeq EXCEPT !["w1"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ stopReq' = FALSE
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfOwner, wfAttempt, wfWorker, tkUsed, reclaim,
                 badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Takeover coordinator takes over failed w1 (races with w2's reclaimStoppedWriter)
TakeoverW1 ==
  /\ ~tkUsed
  /\ wfStatus["w1"] = "failed"
  /\ wfOwner["w1"] = NULL
  /\ wfAttempt["w1"] = 1
  /\ workerLive["wk1"] = "exited"
  /\ mutexOwner = NULL
  /\ locks["w1"].held
  /\ wfOwner' = [wfOwner EXCEPT !["w1"] = "tk"]
  /\ wfStatus' = [wfStatus EXCEPT !["w1"] = "running"]
  /\ wfAttempt' = [wfAttempt EXCEPT !["w1"] = 2]
  /\ wfWorker' = [wfWorker EXCEPT !["w1"] = "wk2"]
  /\ wfSeq' = [wfSeq EXCEPT !["w1"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ workerLive' = [workerLive EXCEPT !["wk2"] = "live"]
  /\ locks' = [locks EXCEPT !["w1"] = [held |-> TRUE, owner |-> "tk", attempt |-> 2, worker |-> "wk2", path |-> "dir"]]
  /\ tkUsed' = TRUE
  /\ UNCHANGED <<w2Path, mutexOwner, stopReq, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* w2 enters mutex to try acquiring lock (sequential per coordinator: waits while reclaim is active)
W2ClaimMutex ==
  /\ wfStatus["w2"] = "pending"
  /\ reclaim.phase = "idle"
  /\ mutexOwner = NULL
  /\ mutexOwner' = "w2"
  /\ UNCHANGED <<w2Path, locks, wfOwner, wfStatus, wfAttempt, wfWorker, wfSeq, workerLive,
                 stopReq, tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* w2 acquires lock if no overlapping writer holds a lock (write-lock.js acquire)
W2Acquire ==
  /\ wfStatus["w2"] = "pending"
  /\ mutexOwner = "w2"
  /\ ~HasOverlappingLock("w2", w2Path)
  /\ locks' = [locks EXCEPT !["w2"] = [held |-> TRUE, owner |-> "c2", attempt |-> 1, worker |-> "wk3", path |-> w2Path]]
  /\ wfStatus' = [wfStatus EXCEPT !["w2"] = "running"]
  /\ wfAttempt' = [wfAttempt EXCEPT !["w2"] = 1]
  /\ wfWorker' = [wfWorker EXCEPT !["w2"] = "wk3"]
  /\ wfSeq' = [wfSeq EXCEPT !["w2"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ workerLive' = [workerLive EXCEPT !["wk3"] = "live"]
  /\ mutexOwner' = NULL
  /\ UNCHANGED <<w2Path, wfOwner, stopReq, tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* w2 fails overlap check and releases mutex (enters reclaim path on next step)
W2AcquireBlocked ==
  /\ wfStatus["w2"] = "pending"
  /\ mutexOwner = "w2"
  /\ HasOverlappingLock("w2", w2Path)
  /\ mutexOwner' = NULL
  /\ UNCHANGED <<w2Path, locks, wfOwner, wfStatus, wfAttempt, wfWorker, wfSeq, workerLive,
                 stopReq, tkUsed, reclaim, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Async boundary 1 of reclaimStoppedWriter: snapshot read + proveWorkerEnded (before ownership claim)
ReclaimStartProve ==
  /\ wfStatus["w2"] = "pending"
  /\ HasOverlappingLock("w2", w2Path)
  /\ reclaim.phase = "idle"
  /\ locks["w1"].held
  /\ wfStatus["w1"] \in {"failed", "cancelled", "unknown"}
  /\ wfOwner["w1"] = NULL
  /\ wfWorker["w1"] # NULL
  /\ workerLive[wfWorker["w1"]] = "exited"
  /\ reclaim' = [
       phase |-> "proving",
       target |-> "w1",
       snapSeq |-> wfSeq["w1"],
       snapAttempt |-> wfAttempt["w1"],
       snapWorker |-> wfWorker["w1"],
       provenEnded |-> TRUE
     ]
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfOwner, wfStatus, wfAttempt, wfWorker, wfSeq,
                 workerLive, stopReq, tkUsed, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Async boundary 2: acquireOwnership on holder workflow (fails closed if takeover claimed it)
ReclaimClaimOwner ==
  /\ reclaim.phase = "proving"
  /\ reclaim.target = "w1"
  /\ wfOwner["w1"] = NULL
  /\ wfOwner' = [wfOwner EXCEPT !["w1"] = "c2"]
  /\ reclaim' = [reclaim EXCEPT !.phase = "claimed"]
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfStatus, wfAttempt, wfWorker, wfSeq, workerLive,
                 stopReq, tkUsed, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* If takeover claimed w1 during async proof, reclaim aborts cleanly
ReclaimAbortBusy ==
  /\ reclaim.phase = "proving"
  /\ reclaim.target = "w1"
  /\ wfOwner["w1"] # NULL
  /\ reclaim' = [phase |-> "idle", target |-> NULL, snapSeq |-> 0, snapAttempt |-> 0, snapWorker |-> NULL, provenEnded |-> FALSE]
  /\ UNCHANGED <<w2Path, mutexOwner, locks, wfOwner, wfStatus, wfAttempt, wfWorker, wfSeq,
                 workerLive, stopReq, tkUsed, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Async boundary 3: re-check latest snapshot vs snapSeq/attempt/worker, then release lock + release ownership
ReclaimCommit ==
  /\ reclaim.phase = "claimed"
  /\ reclaim.target = "w1"
  /\ mutexOwner = NULL
  /\ wfOwner["w1"] = "c2"
  /\ IF wfStatus["w1"] \in {"failed", "cancelled", "unknown"}
        /\ wfSeq["w1"] = reclaim.snapSeq
        /\ wfAttempt["w1"] = reclaim.snapAttempt
        /\ wfWorker["w1"] = reclaim.snapWorker
        /\ reclaim.provenEnded
        /\ locks["w1"].held
     THEN
       /\ badNonOwnerUnlock' = (badNonOwnerUnlock \/ (wfOwner["w1"] # "c2"))
       /\ badReclaimWhileLive' = (badReclaimWhileLive \/ (workerLive[locks["w1"].worker] \in {"live", "uncertain"}))
       /\ badStaleRelease' = (badStaleRelease \/ (locks["w1"].attempt # reclaim.snapAttempt \/ locks["w1"].worker # reclaim.snapWorker))
       /\ locks' = [locks EXCEPT !["w1"] = [held |-> FALSE, owner |-> NULL, attempt |-> 0, worker |-> NULL, path |-> "dir"]]
       /\ wfSeq' = [wfSeq EXCEPT !["w1"] = IF @ < 4 THEN @ + 1 ELSE @]
     ELSE
       /\ UNCHANGED <<locks, wfSeq, badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>
  /\ wfOwner' = [wfOwner EXCEPT !["w1"] = NULL]
  /\ reclaim' = [phase |-> "idle", target |-> NULL, snapSeq |-> 0, snapAttempt |-> 0, snapWorker |-> NULL, provenEnded |-> FALSE]
  /\ UNCHANGED <<w2Path, mutexOwner, wfStatus, wfAttempt, wfWorker, workerLive, stopReq, tkUsed>>

\* w2 finishes after acquiring lock
W2Finish ==
  /\ wfStatus["w2"] = "running"
  /\ mutexOwner = NULL
  /\ locks["w2"].held
  /\ wfStatus' = [wfStatus EXCEPT !["w2"] = "accepted"]
  /\ locks' = [locks EXCEPT !["w2"] = [held |-> FALSE, owner |-> NULL, attempt |-> 0, worker |-> NULL, path |-> w2Path]]
  /\ workerLive' = [workerLive EXCEPT !["wk3"] = "exited"]
  /\ wfSeq' = [wfSeq EXCEPT !["w2"] = IF @ < 4 THEN @ + 1 ELSE @]
  /\ UNCHANGED <<w2Path, mutexOwner, wfOwner, wfAttempt, wfWorker, stopReq, tkUsed, reclaim,
                 badNonOwnerUnlock, badReclaimWhileLive, badStaleRelease>>

\* Terminal stuttering state so TLC distinguishes clean termination from mid-protocol deadlock
Terminated ==
  /\ wfStatus["w2"] = "accepted"
  /\ wfStatus["w1"] \in {"accepted", "cancelled", "failed", "unknown"}
  /\ reclaim.phase = "idle"
  /\ mutexOwner = NULL
  /\ UNCHANGED vars

\* Fail-closed terminal state when w1 stopped unproven (lock remains held, w2 waits safely)
FailClosedStopped ==
  /\ wfStatus["w1"] = "unknown"
  /\ locks["w1"].held
  /\ workerLive[wfWorker["w1"]] = "uncertain"
  /\ HasOverlappingLock("w2", w2Path)
  /\ wfStatus["w2"] = "pending"
  /\ reclaim.phase = "idle"
  /\ mutexOwner = NULL
  /\ UNCHANGED vars

Next ==
  \/ \E wk \in Workers : WorkerExit(wk)
  \/ W1WorkerDoneAccepted
  \/ W1WorkerDoneFailed
  \/ W1OwnerExitsAfterFail
  \/ W1RequestStop
  \/ W1StopProven
  \/ W1StopUnproven
  \/ TakeoverW1
  \/ W2ClaimMutex
  \/ W2Acquire
  \/ W2AcquireBlocked
  \/ ReclaimStartProve
  \/ ReclaimClaimOwner
  \/ ReclaimAbortBusy
  \/ ReclaimCommit
  \/ W2Finish
  \/ Terminated
  \/ FailClosedStopped

Fairness ==
  /\ WF_vars(W2ClaimMutex)
  /\ WF_vars(W2Acquire)
  /\ WF_vars(W2AcquireBlocked)
  /\ WF_vars(ReclaimStartProve)
  /\ WF_vars(ReclaimClaimOwner)
  /\ WF_vars(ReclaimAbortBusy)
  /\ WF_vars(ReclaimCommit)
  /\ WF_vars(W2Finish)
  /\ WF_vars(W1OwnerExitsAfterFail)
  /\ \A wk \in Workers : WF_vars(WorkerExit(wk))

Spec == Init /\ [][Next]_vars /\ Fairness

\* Safety Invariants
V03_1_ExclusiveOverlapping ==
  \A a, b \in Workflows :
    (a # b /\ locks[a].held /\ locks[b].held /\ locks[a].path = locks[b].path) => FALSE

V03_2_AncestorDescendantConflict ==
  \A a, b \in Workflows :
    (a # b /\ locks[a].held /\ locks[b].held /\ locks[a].path # locks[b].path) => ~Overlap(locks[a].path, locks[b].path)

V03_3_NonOwnerCannotUnlock == ~badNonOwnerUnlock

V03_4_NoReclaimWhileLive == ~badReclaimWhileLive

V03_5_StaleReleaseCannotUnlockNewOwner == ~badStaleRelease

\* Liveness: waiting writer eventually acquires under fair execution and persistent safe reclaim conditions
\* (If takeover intervenes and later leaves w1 in fail-closed "unknown", w2 is required to keep waiting safely.)
SafeReclaimReady ==
  /\ locks["w1"].held
  /\ wfStatus["w1"] = "failed"
  /\ wfOwner["w1"] = NULL
  /\ wfWorker["w1"] # NULL
  /\ workerLive[wfWorker["w1"]] = "exited"

V03_6_WaitingWriterAcquires ==
  (wfStatus["w2"] = "pending" /\
   <>[](locks["w2"].held \/ wfStatus["w2"] = "accepted" \/
        SafeReclaimReady \/ (reclaim.phase = "claimed" /\ reclaim.target = "w1") \/
        ~HasOverlappingLock("w2", w2Path)))
    => <> (locks["w2"].held \/ wfStatus["w2"] = "accepted")

=============================================================================
