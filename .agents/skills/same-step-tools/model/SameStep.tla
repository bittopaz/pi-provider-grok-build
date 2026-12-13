---- MODULE SameStep ----
EXTENDS Integers

\* One Grok Build model step in src/grok-build-session.ts.
\*
\* StepStart     applyUpdate on step-started. It sets stepOpen and scheduleFlush
\*              clears the timer while the announced set is still short.
\* Execute       customTools execute, then scheduleFlush.
\* TimerFire     the FLUSH_QUIET_MS callback in scheduleFlush.
\* StallFire     the FLUSH_STALL_MS callback in armStall. It delivers a short
\*              set while the step is still open.
\* StepComplete  applyUpdate on step-completed. It clears stepOpen and calls flushParks.
\* LateExecute   execute after flushParks has closed the sink.
\*
\* TimerWaitsForStep is the stepOpen guard on the quiet timer. The current code
\* sets it: scheduleFlush returns while the step is open and the announced set
\* is still short, step-started clears the timer, and the timer callback returns
\* before it clears expectedToolCount. The 8s stall is a different callback. It
\* may deliver that short set while the step is open. A full announced set is
\* delivered by the quiet timer even while the step is open, once text has been
\* quiet for FLUSH_QUIET_MS. That full-set path is outside this model.
\* The broken flag removes the quiet-timer guard, so that timer can deliver a
\* short set while the step is still open. quietDelivered records that delivery.

CONSTANTS TimerWaitsForStep
ASSUME TimerWaitsForStep \in BOOLEAN

VARIABLES
  step,       \* "idle" | "open" | "done"
  parked,     \* calls parked and not yet delivered. At most 2.
  delivered,  \* calls a flush has delivered. At most 2.
  rejected,   \* calls answered with the late error. At most 1.
  timer,      \* the quiet timer is armed
  closed,     \* flushParks has closed the sink
  quietDelivered \* the quiet timer delivered a short set while the step was open

vars == <<step, parked, delivered, rejected, timer, closed, quietDelivered>>

Init ==
  /\ step = "idle"
  /\ parked = 0
  /\ delivered = 0
  /\ rejected = 0
  /\ timer = FALSE
  /\ closed = FALSE
  /\ quietDelivered = FALSE

StepStart ==
  /\ step = "idle"
  /\ ~closed
  /\ step' = "open"
  /\ timer' = IF TimerWaitsForStep THEN FALSE ELSE timer
  /\ UNCHANGED <<parked, delivered, rejected, closed, quietDelivered>>

Execute ==
  /\ ~closed
  /\ parked < 2
  /\ parked' = parked + 1
  /\ timer' = IF TimerWaitsForStep /\ step = "open" THEN FALSE ELSE TRUE
  /\ UNCHANGED <<step, delivered, rejected, closed, quietDelivered>>

LateExecute ==
  /\ closed
  /\ rejected < 1
  /\ rejected' = rejected + 1
  /\ UNCHANGED <<step, parked, delivered, timer, closed, quietDelivered>>

TimerFire ==
  /\ timer
  /\ IF TimerWaitsForStep /\ step = "open"
     THEN /\ timer' = FALSE
          /\ UNCHANGED <<step, parked, delivered, rejected, closed, quietDelivered>>
     ELSE /\ parked > 0
          /\ timer' = FALSE
          /\ delivered' = delivered + parked
          /\ parked' = 0
          /\ closed' = TRUE
          /\ quietDelivered' = (step = "open")
          /\ UNCHANGED <<step, rejected>>

StallFire ==
  /\ step = "open"
  /\ ~closed
  /\ parked > 0
  /\ parked' = 0
  /\ delivered' = delivered + parked
  /\ closed' = TRUE
  /\ timer' = FALSE
  /\ UNCHANGED <<step, rejected, quietDelivered>>

StepComplete ==
  /\ step = "open"
  /\ step' = "done"
  /\ IF parked > 0
     THEN /\ delivered' = delivered + parked
          /\ parked' = 0
          /\ closed' = TRUE
          /\ timer' = FALSE
     ELSE /\ timer' = FALSE
          /\ UNCHANGED <<parked, delivered, closed, quietDelivered>>
  /\ UNCHANGED <<rejected, quietDelivered>>

Done ==
  /\ step = "done"
  /\ ~timer
  /\ parked = 0
  /\ UNCHANGED vars

Next ==
  \/ StepStart
  \/ Execute
  \/ LateExecute
  \/ TimerFire
  \/ StallFire
  \/ StepComplete
  \/ Done

Fairness ==
  /\ WF_vars(StepComplete)
  /\ WF_vars(TimerFire)

Spec == Init /\ [][Next]_vars /\ Fairness

\* The 100ms quiet timer does not deliver a short set while the step is open.
\* The 8s stall may. A later call can be rejected only after a delivery has
\* closed the sink.
QuietWaits ==
  [](quietDelivered = FALSE)

RejectAfterClose ==
  [](rejected > 0 => closed)

\* A call that parked during the open step is delivered once the step completes.
StepDelivers ==
  []((step = "open" /\ parked > 0) => <>(step = "done" /\ delivered > 0))

TypeOK ==
  /\ step \in {"idle", "open", "done"}
  /\ parked \in 0..2
  /\ delivered \in 0..2
  /\ rejected \in 0..1
  /\ timer \in BOOLEAN
  /\ closed \in BOOLEAN
  /\ quietDelivered \in BOOLEAN
  /\ parked + delivered \in 0..2
  /\ (timer => parked > 0 /\ ~closed)
  /\ (closed => delivered > 0)
  /\ (quietDelivered => closed)

====
