---
description: Find the bugs in the changed code and fix them, round after round until none is left
argument-hint: "[once] [target or focus]"
---
Find the real bugs in the changed code and fix them.

## Scope

Arguments: `$ARGUMENTS`

- `once` means a single round that reports without fixing; drop it from the rest.
- A PR number or URL: `gh pr diff <n>`. A commit range, a branch (`git diff <default>...<branch>`) or paths: that. `branch`: the whole branch. `wip`: uncommitted and untracked changes only. Any other text is a focus to weigh, not a scope.
- With no scope given: if an earlier `/code-review` in this conversation ended with `code-review snapshot: <sha>` and `git merge-base --is-ancestor <sha>^ HEAD` succeeds, only what changed since then, untracked files included: `t=$(mktemp) && GIT_INDEX_FILE=$t git read-tree HEAD && GIT_INDEX_FILE=$t git add -A && git diff <sha> "$(GIT_INDEX_FILE=$t git write-tree)"; rm -f "$t"`. If nothing changed, say so and stop.
- Otherwise, on a branch ahead of the default branch (`origin/HEAD`, else `main` or `master`): `git diff $(git merge-base HEAD <default>)` (committed and uncommitted) plus untracked files.
- Otherwise, if the branch is ahead of its upstream (`git rev-list --count @{upstream}..HEAD` is above 0): the unpushed commits with uncommitted changes, `git diff @{upstream}`, plus untracked files.
- Otherwise: uncommitted and untracked changes; with none, the last commit (`git show HEAD`).

Say the scope in one line, then start.

## Rounds

Each round is a fresh reviewer that has not seen earlier rounds: start it with the `subagent` tool and `background: false` (it is in the `subagents` namespace, called from a codemode script; if subagents are not available, do the rounds yourself). Give it the round task below, the scope and its diff command, the focus if any, and the findings earlier rounds already handled, which it must not report again unless their fix is wrong.

Every round reviews the whole scope, not only the previous round's fixes. Stop after a round that ends with `BUGS_FIXED: 0`, or after 5 rounds. With `once`, run one round that does not edit files and ends with the findings list only.

Round task:

> Review the changed code for real bugs, then fix them. Catch every bug a careful senior reviewer would catch: here a missed bug costs more than a false alarm.
>
> Go through four angles. For each candidate note `file:line`, the problem and a concrete failure scenario (inputs or state → wrong output, crash, data loss). Keep every candidate with a nameable scenario.
> 1. Line by line: read every hunk and the whole function around it; bugs in unchanged lines of a touched function count. Ask what input, state, timing or platform makes each line wrong: inverted or wrong conditions, off-by-one, null/undefined access, missing `await`, falsy-zero checks, copy-paste with the wrong variable, swallowed errors, races, resource leaks.
> 2. Removed behavior: for every deleted or replaced line, name what it guaranteed and find where the new code guarantees it again. Not found: a dropped guard, error path, validation or tested case.
> 3. Callers and callees: for each changed function, grep its callers. Does a new precondition, return shape, exception or ordering break one? Does another change in the diff make a call unsafe?
> 4. Project rules: read the AGENTS.md / CLAUDE.md files at the repo root and in the directories above changed files; flag only a clear violation where you can quote the rule and the line that breaks it.
>
> Merge duplicates. Fix every finding, most severe first; skip one only if the fix would change intended behavior, reach well outside the scope, or the finding turns out wrong. Add no defensive code for problems you cannot name a scenario for. Do not commit. End with one line per finding, `file:line — problem — fixed | skipped: reason`, then a last line `BUGS_FIXED: <n>`, where n counts the real bugs fixed (not rule violations or minor issues).

## End

After the last round, run the project's checks (tests, typecheck, lint) and fix what the rounds broke. Reply with the rounds run and one line per finding across all rounds: `file:line — problem — fixed | skipped: reason`.

Then record the reviewed state without touching the index or the working tree, and end your reply with the printed sha:

```sh
t=$(mktemp) && GIT_INDEX_FILE=$t git read-tree HEAD && GIT_INDEX_FILE=$t git add -A && git commit-tree "$(GIT_INDEX_FILE=$t git write-tree)" -p HEAD -m code-review; rm -f "$t"
```

`code-review snapshot: <sha>`
