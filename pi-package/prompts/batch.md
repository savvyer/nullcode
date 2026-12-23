---
description: Make a large change in parallel across many subagents, each in its own worktree
argument-hint: "<instruction>"
---
Carry out this change across the codebase in parallel:

$ARGUMENTS

If the line above is empty, ask the user what change to make and stop.

## 1. Plan

1. Research what the change touches with read-only subagents (`background: false`; the `subagent` tool is in the `subagents` namespace, called from a codemode script, at most 10 at once with `Promise.allSettled`): every file, pattern and call site, and the conventions the change must follow so all units do it the same way.
2. Split the work into 5–30 independent units: few files → near 5, hundreds → near 30. Each unit can be done and merged without any other, touches files no other unit touches, and is about the same size as the others. Prefer slicing by directory or module.
3. Find how a worker verifies its unit end to end, beyond unit tests: an e2e or integration suite, starting the app and exercising the change, a dev server and curl, a browser. Write it as concrete commands. If there is none, unit tests and typecheck are enough.
4. Add one task per unit with `task_create`, and show the user the plan: units (title, files, one-line change) and the verification recipe. Then go on without waiting, unless the instruction is ambiguous in a way that changes the plan: then ask and stop.

## 2. Run

Start one subagent per unit, each with `worktree: true` and a self-contained prompt: the overall goal, this unit's title, files and change, the conventions found, the verification recipe, its task id, and these instructions:

> Make the change for your unit only. Then review your own diff for real bugs (line by line, removed behavior, broken callers) and fix them, run the project's tests and typecheck and fix failures, and run the verification recipe. Commit everything on your branch with a conventional message. Mark your task completed. End your reply with `BRANCH: <branch>` and one line of what you verified, or `FAILED: <reason>`.

At most 10 subagents run at once: start the first 10 together with `Promise.allSettled`, then the next units as results arrive.

## 3. Merge

As results arrive, merge each finished branch into the current checkout (`git merge --no-edit <branch>`), resolving conflicts so both changes survive. Retry a failed unit once with `subagent_send` and the failure; after that, do it yourself. When all units are in, run the full test suite and typecheck and fix what is broken.

End with a table of unit, status, branch and note, then one line such as "24/24 units merged, tests pass".
