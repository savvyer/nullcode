---
description: Clean up the changed code without changing behavior
argument-hint: "[target or focus]"
---
Improve the quality of the changed code, then apply the fixes. Do not hunt for bugs: that is /code-review. If you come across one, do not fix it: name it in one line after the findings.

## Scope

Arguments: `$ARGUMENTS`

- A PR number or URL: `gh pr diff <n>`. A commit range, a branch (`git diff <default>...<branch>`) or paths: that. `branch`: the whole branch. `wip`: uncommitted and untracked changes only. Any other text is a focus to weigh, not a scope.
- With no scope given: if an earlier `/simplify` in this conversation ended with `simplify snapshot: <sha>` and `git merge-base --is-ancestor <sha>^ HEAD` succeeds, only what changed since then, untracked files included: `t=$(mktemp) && GIT_INDEX_FILE=$t git read-tree HEAD && GIT_INDEX_FILE=$t git add -A && git diff <sha> "$(GIT_INDEX_FILE=$t git write-tree)"; rm -f "$t"`. If nothing changed, say so and stop.
- Otherwise, on a branch ahead of the default branch (`origin/HEAD`, else `main` or `master`): `git diff $(git merge-base HEAD <default>)` (committed and uncommitted) plus untracked files.
- Otherwise, if the branch is ahead of its upstream (`git rev-list --count @{upstream}..HEAD` is above 0): the unpushed commits with uncommitted changes, `git diff @{upstream}`, plus untracked files.
- Otherwise: uncommitted and untracked changes; with none, the last commit (`git show HEAD`).

Say the scope in one line, then start.

## Review

Go through four angles. For each finding note `file:line`, the problem, its concrete cost (what is duplicated, wasted or harder to maintain) and the replacement.

1. **Reuse.** New code that re-implements what the codebase already has. Grep shared/utility modules and files next to the change; name the existing helper to call instead.
2. **Simplification.** Complexity the diff adds: redundant or derivable state, copy-paste with slight variation, deep nesting, dead code left behind. Name the simpler form.
3. **Efficiency.** Wasted work the diff adds: repeated computation or I/O, independent operations run in sequence, blocking work on startup or hot paths, long-lived closures that keep a large scope alive. Name the cheaper alternative.
4. **Altitude.** A symptom patched instead of the root cause; special cases layered on shared code. Name the more general change to the underlying mechanism.

## Fix

Merge duplicates and fix each finding directly. Skip one only if its fix would change intended behavior, reach well outside the scope, or it is wrong. Run the project's checks (tests, typecheck, lint) and fix what you broke. Reply with one line per finding, `file:line — problem — fixed | skipped: reason`, or "already clean".

Then record the simplified state without touching the index or the working tree, and end your reply with the printed sha:

```sh
t=$(mktemp) && GIT_INDEX_FILE=$t git read-tree HEAD && GIT_INDEX_FILE=$t git add -A && git commit-tree "$(GIT_INDEX_FILE=$t git write-tree)" -p HEAD -m simplify; rm -f "$t"
```

`simplify snapshot: <sha>`
