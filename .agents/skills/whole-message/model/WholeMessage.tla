---- MODULE WholeMessage ----
EXTENDS Integers

\* One tool message in src/grok-build-session.ts.
\*
\* SyncText     a text-delta in the same callback as the tool list
\* EndSync      that callback returns. A microtask can run before the next task.
\* AfterCallback the callback has returned and the next task has not run.
\*              The broken code flushes here, on a microtask. The current code
\*              does not. It armed the quiet timer from scheduleFlush.
\* NextText     a text-delta already scheduled on the next task, before
\*              FLUSH_QUIET_MS. An open sink appends it and rearms the timer.
\*              A closed sink holds it for the next assistant message.
\* SkipTail     that next text callback never comes
\* QuietFlush   the FLUSH_QUIET_MS callback calls flushParks
\*
\* ImmediateFlush is the microtask close. The current code sets it FALSE.

CONSTANT ImmediateFlush
ASSUME ImmediateFlush \in BOOLEAN

VARIABLES
  phase,    \* "sync" | "micro" | "next" | "quiet" | "done"
  parts,    \* text deltas joined onto this tool message. 0, 1, or 2.
  spilled,  \* the later delta was held for the next assistant message
  closed    \* flushParks has closed the sink

vars == <<phase, parts, spilled, closed>>

Init ==
  /\ phase = "sync"
  /\ parts = 0
  /\ spilled = FALSE
  /\ closed = FALSE

SyncText ==
  /\ phase = "sync"
  /\ parts = 0
  /\ parts' = 1
  /\ UNCHANGED <<phase, spilled, closed>>

EndSync ==
  /\ phase = "sync"
  /\ parts = 1
  /\ phase' = "micro"
  /\ UNCHANGED <<parts, spilled, closed>>

AfterCallback ==
  /\ phase = "micro"
  /\ phase' = "next"
  /\ closed' = IF ImmediateFlush THEN TRUE ELSE closed
  /\ UNCHANGED <<parts, spilled>>

NextText ==
  /\ phase = "next"
  /\ phase' = "quiet"
  /\ IF closed
     THEN /\ spilled' = TRUE
          /\ parts' = parts
     ELSE /\ parts' = 2
          /\ spilled' = spilled
  /\ UNCHANGED closed

SkipTail ==
  /\ phase = "next"
  /\ phase' = "quiet"
  /\ UNCHANGED <<parts, spilled, closed>>

QuietFlush ==
  /\ phase = "quiet"
  /\ ~closed
  /\ closed' = TRUE
  /\ phase' = "done"
  /\ UNCHANGED <<parts, spilled>>

CloseAlready ==
  /\ phase = "quiet"
  /\ closed
  /\ phase' = "done"
  /\ UNCHANGED <<parts, spilled, closed>>

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ SyncText
  \/ EndSync
  \/ AfterCallback
  \/ NextText
  \/ SkipTail
  \/ QuietFlush
  \/ CloseAlready
  \/ Done

\* The callback return, the microtask slot, and the quiet flush are the
\* runtime's job. The next text callback may never come.
Fairness ==
  /\ WF_vars(EndSync)
  /\ WF_vars(AfterCallback)
  /\ WF_vars(QuietFlush)
  /\ WF_vars(CloseAlready)

Spec == Init /\ [][Next]_vars /\ Fairness

\* A text callback that was already scheduled before the quiet gap is part of
\* this tool message. It is not written at the start of the next reply.
NoSpill == ~spilled

TypeOK ==
  /\ phase \in {"sync", "micro", "next", "quiet", "done"}
  /\ parts \in 0..2
  /\ spilled \in BOOLEAN
  /\ closed \in BOOLEAN
  /\ (spilled => closed)
  /\ (phase = "done" => closed)
  /\ (parts = 2 => ~spilled)

====
