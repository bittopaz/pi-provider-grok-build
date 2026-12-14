---
name: reproduce-and-fix
description: "Answer an abnormal Pi or provider report, then fix it only after a live repro. Use when the user points at something that looks wrong, asks why it happened, asks whether it is a bug, or asks to debug and fix it."
---

# Reproduce and fix

The user sees something that looks wrong, such as a footer percent, a compact, or a turn that stays on Working. They ask why, then whether it is a bug, then to fix it. Do these steps in order.

## Answer first

Explain the cause from the session and the code. Put the number they saw next to the check that disagreed with it. If it is not a bug, stop. A why question by itself is only this step.

## Show the bug before any edit

Start this step when they ask to fix it, including "if it is a bug, fix it". Do it before the first edit, without waiting to be asked.

When a generic bug-fix playbook also routes this work, this step replaces its reproduce step in this repo. The verify skill's print harness drives the verify skill's own checks. It is not the repro form.

Run `echo ${REX_BLOCK:-unset}` first. When it prints a block id, use "Inside Rex" below. The panes are the repro, and a `pi -p` run inside Rex does not replace them. When it prints `unset`, use "Outside Rex" below.

## Inside Rex

1. Tell them the tab name.
2. Run `.agents/skills/rex-live/rex-live.sh before SLUG DESC COMMAND`, where COMMAND starts a normal interactive `pi` at its prompt. The [Before] pane is a live model session, not a test runner, a script, or command output. Reproduced means the user-visible symptom appears in that session: the turn stays on Working, the duplicated reply lands, the footer shows the wrong number.
3. Load the buggy build into that session. When the main checkout is unedited, omit `--agent-dir`, so the pane loads the package in their usual settings. When the main checkout already carries the fix, build the code at the buggy commit in a worktree, and start the pane's `pi` with an `--agent-dir` copy whose package entry for this repo points at that worktree.
4. Run the pane on the cheapest model that can still produce the symptom, and use that same model in the [After] pane. A repro that needs only the buggy provider behavior does not need the reported premium model; name the model from the report only when the symptom is model behavior a cheaper model cannot produce.
5. Send each prompt that produces the symptom with `rex-live.sh prompt SLUG`. Use the prompts from the real occurrence when they exist (their session transcript, the job log); otherwise write the shortest prompt that triggers it. A prompt with no text reads stdin. A raw `rex send` is not replayed.

The left pane has to show the bug.

A trigger that is model behavior can refuse to fire on demand. Replay the recorded prompts up to three times before giving up. When the symptom still does not appear, say live repro not forceable, then fall back to the deterministic proof: run the regression test against the buggy build in the [Before] pane and against the fixed build in the [After] pane, and label that in the report as the test fallback, never as a live repro. Going straight to the tests without driving a live session is not an option.

## Fix in a worktree

Use a sibling git worktree. Leave the main checkout unchanged, because the repro loads it. When the main checkout already carries the fix from an earlier session, keep the fix there and put the pre-fix build in the worktree instead, so the repro loads the worktree. Symlink `node_modules` from the main checkout when the worktree has none. Review the diff before reporting. When subagents can run, use a two-seat panel from two model families. Do not commit unless they ask.

## Show the same prompts after the fix, inside Rex

In that same tab, run `rex-live.sh after SLUG DESC COMMAND`.

`COMMAND` starts a new `pi` with `--agent-dir` and a fresh `--session-dir`. In that agent dir, keep their other packages and point this repo's package entry at whichever tree carries the fix: the worktree, or the main checkout when the fix sits there. `after` then sends the recorded prompts. Give it several minutes. Read both panes with `rex-live.sh capture SLUG`.

The left pane still shows the bug. The right pane runs the same prompts without it.

Leave the tab up until the user has reviewed the panes. Then close it with `rex-live.sh close SLUG`. Do not leave it for the user to clean up.

## Outside Rex

Tell the user the repro is a print run, not a live pane. Run the repro with `pi -p`, fix in the worktree, then run `pi -p` again with the same prompts and an agent dir that loads the worktree. Keep the scratch and evidence beside the worktree, not under `/tmp`. The system clears `/tmp` periodically. When the print repro does not produce the symptom, run the regression test against the buggy build and the fixed build, and label that in the report as the test fallback.

Pane commands, the wait between prompts, and `rex-live.test.sh` are in `.agents/skills/rex-live/SKILL.md`.
