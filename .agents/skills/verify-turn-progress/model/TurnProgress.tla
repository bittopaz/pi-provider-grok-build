---- MODULE TurnProgress ----
EXTENDS Integers
\* One Pi turn in src/grok-build-session.ts, checked for a hang on "Working".
\*
\* Each action is one yield point in that file. The names match the code:
\*   Execute, Retry          customTools execute, scheduleFlush
\*   List                     applyUpdate "tool-requests-listed", scheduleFlush
\*   Text                     applyUpdate "text-delta", scheduleFlush
\*   TimerFire                the FLUSH_QUIET_MS callback in scheduleFlush
\*   WaitReply, RunFails      startDrive after run.wait, or the runGrokBuildTurn catch
\*   PiPlain                  runGrokBuildTurn resumes when the tool result has no new user text
\*   PiSteer                  runGrokBuildTurn with new user text and no image
\*   PiImage                  the same branch when the new user message has an image
\*   FollowReply, FollowFails the follow-up startDrive
\*   Abort                    watch, the park abort listener, or signal.aborted
\*
\* QuietFlushesShort is the line in the timer callback that sets
\* expectedToolCount to undefined before flushParks. ResolveBeforeSteer is the
\* resolvePark loop that runs before await planSteer.

CONSTANTS QuietFlushesShort, ResolveBeforeSteer, DeliverFullWhileOpen
ASSUME QuietFlushesShort \in BOOLEAN /\ ResolveBeforeSteer \in BOOLEAN /\ DeliverFullWhileOpen \in BOOLEAN

VARIABLES
  status,     \* "working" | "parked" | "steering" | "followWorking" | "done"
  outcome,    \* "none" | "reply" | "tool" | "error" | "aborted"
  arrived,    \* fresh parked calls on the open step. At most 2.
  announced,  \* 0 means tool-requests-listed has not arrived. Otherwise its callCount, 1 or 2.
  timer,      \* the 100ms quiet timer is armed
  texts,      \* text-delta events on this step. At most 2.
  lists,      \* tool-requests-listed events on this step. At most 2.
  retries,    \* a second execute of a call that is already parked. At most 1.
  follow,     \* "none" | "plain" | "steer" | "image"
  open        \* step-started has fired and the calls have not been delivered

vars == <<status, outcome, arrived, announced, timer, texts, lists, retries, follow, open>>

\* scheduleFlush. While the step is open a short set does not arm the timer.
\* A full announced set, and any set while the step is closed, arms the quiet
\* timer. A later text-delta runs scheduleFlush again and rearms it, so that
\* text still joins this message. DeliverFullWhileOpen is the timer callback
\* delivering the full set while the step is open. FALSE waits for
\* step-completed, which the SDK sends only after those tools finish.
Schedule ==
  IF open /\ ~(announced' > 0 /\ arrived' >= announced')
  THEN timer' = FALSE
  ELSE timer' = TRUE

\* Drop the step's bookkeeping once the stream has left the tool step.
ResetStep ==
  /\ arrived' = 0
  /\ announced' = 0
  /\ timer' = FALSE
  /\ texts' = 0
  /\ lists' = 0
  /\ retries' = 0
  /\ open' = FALSE

Init ==
  /\ status = "working"
  /\ outcome = "none"
  /\ arrived = 0
  /\ announced = 0
  /\ timer = FALSE
  /\ texts = 0
  /\ lists = 0
  /\ retries = 0
  /\ follow = "none"
  /\ open = FALSE

\* customTools execute parks one call and arms the flush. The second call may never arrive.
Execute ==
  /\ status = "working"
  /\ arrived < 2
  /\ arrived' = arrived + 1
  /\ announced' = announced
  /\ Schedule
  /\ UNCHANGED <<status, outcome, texts, lists, retries, follow, open>>

\* applyUpdate tool-requests-listed. The list may never arrive, and callCount may exceed the calls that park.
\* With no fresh park, scheduleFlush returns without arming anything. It still records the count.
List ==
  /\ status = "working"
  /\ lists < 2
  /\ lists' = lists + 1
  /\ announced' \in 1..2
  /\ arrived' = arrived
  /\ IF arrived = 0
     THEN timer' = timer
     ELSE Schedule
  /\ UNCHANGED <<status, outcome, texts, retries, follow, open>>

\* The list follows a parked call while the step is open. The code's quiet gap
\* measured that list 11ms after the text. It is not optional in that state.
OpenList ==
  /\ open
  /\ status = "working"
  /\ arrived > 0
  /\ announced = 0
  /\ lists < 2
  /\ lists' = lists + 1
  /\ announced' \in 1..2
  /\ arrived' = arrived
  /\ Schedule
  /\ UNCHANGED <<status, outcome, texts, retries, follow, open>>

\* text-delta rearms the quiet timer while a tool call is parked. It does nothing when none is.
Text ==
  /\ status = "working"
  /\ texts < 2
  /\ texts' = texts + 1
  /\ arrived' = arrived
  /\ announced' = announced
  /\ IF arrived = 0
     THEN timer' = timer
     ELSE Schedule
  /\ UNCHANGED <<status, outcome, lists, retries, follow, open>>

\* execute of an id that is already parked. scheduleFlush runs again.
Retry ==
  /\ status = "working"
  /\ arrived > 0
  /\ retries < 1
  /\ retries' = retries + 1
  /\ arrived' = arrived
  /\ announced' = announced
  /\ Schedule
  /\ UNCHANGED <<status, outcome, texts, lists, follow, open>>

\* step-started calls scheduleFlush. A short set drops the quiet timer.
\* A full announced set arms it again, so the calls are still delivered.
StepStart ==
  /\ status = "working"
  /\ ~open
  /\ open' = TRUE
  /\ IF announced > 0 /\ arrived >= announced
     THEN timer' = TRUE
     ELSE timer' = FALSE
  /\ UNCHANGED <<status, outcome, arrived, announced, texts, lists, retries, follow>>

\* The quiet-timer callback. The current code clears the announced count first
\* when the set is still short, so that short step still delivers. The broken
\* variant calls flushParks while the count is still short, flushParks returns,
\* and the timer is not armed again.
\* A short set while the step is open returns without delivering. A full
\* announced set delivers, including while the step is open, unless
\* DeliverFullWhileOpen is FALSE.
TimerFire ==
  /\ status = "working"
  /\ timer
  /\ arrived > 0
  /\ IF open /\ ~(DeliverFullWhileOpen /\ announced > 0 /\ arrived >= announced)
     THEN /\ timer' = FALSE
          /\ UNCHANGED <<status, outcome, follow, arrived, announced, texts, lists, retries, open>>
     ELSE /\ timer' = FALSE
          /\ IF QuietFlushesShort \/ announced = 0 \/ arrived >= announced
             THEN /\ status' = "parked"
                  /\ outcome' = "tool"
                  /\ follow' = "none"
                  /\ ResetStep
             ELSE UNCHANGED <<status, outcome, follow, arrived, announced, texts, lists, retries, open>>

\* startDrive observes run.wait finished and no fresh park remains. The stream closes with a reply.
WaitReply ==
  /\ status = "working"
  /\ arrived = 0
  /\ ~timer
  /\ status' = "done"
  /\ outcome' = "reply"
  /\ follow' = "none"
  /\ ResetStep

\* runGrokBuildTurn's catch, or startDrive seeing a failed run. Optional. The runtime is not required to fail.
RunFails ==
  /\ status = "working"
  /\ status' = "done"
  /\ outcome' = "error"
  /\ follow' = "none"
  /\ ResetStep

\* The next provider call brings the tool result and no new user text.
\* runGrokBuildTurn resolves the park and resumeParked opens the sink. The drive already waiting closes it.
PiPlain ==
  /\ status = "parked"
  /\ follow = "none"
  /\ follow' = "plain"
  /\ status' = "followWorking"
  /\ outcome' = "none"
  /\ UNCHANGED <<arrived, announced, timer, texts, lists, retries, open>>

\* New user text and no image. The current code resolves the park before await planSteer.
\* planSteer can wait for that same park. Resolving first lets it return. Waiting first never returns.
PiSteer ==
  /\ status = "parked"
  /\ follow = "none"
  /\ follow' = "steer"
  /\ outcome' = "none"
  /\ IF ResolveBeforeSteer
     THEN status' = "followWorking"
     ELSE status' = "steering"
  /\ UNCHANGED <<arrived, announced, timer, texts, lists, retries, open>>

\* An image skips planSteer. Both orders then cancel the run and send the new text.
PiImage ==
  /\ status = "parked"
  /\ follow = "none"
  /\ follow' = "image"
  /\ status' = "followWorking"
  /\ outcome' = "none"
  /\ UNCHANGED <<arrived, announced, timer, texts, lists, retries, open>>

FollowReply ==
  /\ status = "followWorking"
  /\ status' = "done"
  /\ outcome' = "reply"
  /\ UNCHANGED <<arrived, announced, timer, texts, lists, retries, follow, open>>

FollowFails ==
  /\ status = "followWorking"
  /\ status' = "done"
  /\ outcome' = "error"
  /\ UNCHANGED <<arrived, announced, timer, texts, lists, retries, follow, open>>

\* AbortSignal. Optional. A turn must finish even when Pi does not abort.
Abort ==
  /\ status \in {"working", "parked", "steering", "followWorking"}
  /\ status' = "done"
  /\ outcome' = "aborted"
  /\ follow' = follow
  /\ ResetStep

Done ==
  /\ status = "done"
  /\ UNCHANGED vars

Next ==
  \/ Execute
  \/ StepStart
  \/ List
  \/ OpenList
  \/ Text
  \/ Retry
  \/ TimerFire
  \/ WaitReply
  \/ RunFails
  \/ PiPlain
  \/ PiSteer
  \/ PiImage
  \/ FollowReply
  \/ FollowFails
  \/ Abort
  \/ Done

\* The quiet timer and a reply are the runtime's job once they are enabled.
\* A second tool call, the list event, text, retry, failure, abort, and which follow-up
\* Pi sends are optional. They may never happen.
Fairness ==
  /\ WF_vars(TimerFire)
  /\ WF_vars(WaitReply)
  /\ WF_vars(FollowReply)
  /\ WF_vars(OpenList)

Spec == Init /\ [][Next]_vars /\ Fairness

\* A stream Pi is showing as Working reaches a tool delivery, a reply, an error, or an abort.
\* "parked" is the tool delivery. "steering" is the follow-up still inside await planSteer,
\* which Pi shows as Working because that stream has not closed.
\* A short set may stay parked while the step is open, waiting for the call the
\* list still owes. A full announced set is not that wait. The SDK will not
\* complete the step until those tools finish, so the full set has to be delivered
\* on its own.
ShortOpen ==
  /\ open
  /\ status = "working"
  /\ announced > arrived

LeavesWorking ==
  []((status \in {"working", "steering", "followWorking"} /\ ~ShortOpen)
     => <>(status \in {"parked", "done"} \/ ShortOpen))

TypeOK ==
  /\ status \in {"working", "parked", "steering", "followWorking", "done"}
  /\ outcome \in {"none", "reply", "tool", "error", "aborted"}
  /\ arrived \in 0..2
  /\ announced \in 0..2
  /\ timer \in BOOLEAN
  /\ texts \in 0..2
  /\ lists \in 0..2
  /\ retries \in 0..1
  /\ follow \in {"none", "plain", "steer", "image"}
  /\ (timer => (arrived > 0))
  /\ ((announced > 0) => (lists > 0))
  /\ (status = "working" => outcome = "none" /\ follow = "none")
  /\ (status = "parked" => outcome = "tool" /\ follow = "none")
  /\ (status = "steering" => outcome = "none" /\ follow = "steer")
  /\ (status = "followWorking" => outcome = "none" /\ follow \in {"plain", "steer", "image"})
  /\ (status = "done" => outcome \in {"reply", "error", "aborted"})
  /\ (status \in {"parked", "steering", "followWorking", "done"} =>
       /\ arrived = 0
       /\ announced = 0
       /\ ~timer
       /\ texts = 0
       /\ lists = 0
       /\ retries = 0
       /\ ~open)
  /\ open \in BOOLEAN

====
