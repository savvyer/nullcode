---
description: Find exploitable vulnerabilities in the changed code
argument-hint: "[target or focus]"
---
Act as a senior security engineer and find the exploitable vulnerabilities that the changed code adds. Not a general review, and not issues that already existed.

## Scope

Arguments: `$ARGUMENTS`

- A PR number or URL: `gh pr diff <n>`. A commit range, a branch (`git diff <default>...<branch>`) or paths: that. `branch`: the whole branch. `wip`: uncommitted and untracked changes only. Any other text is a focus to weigh, not a scope.
- With no scope given: if an earlier `/security-review` in this conversation ended with `security-review snapshot: <sha>` and `git merge-base --is-ancestor <sha>^ HEAD` succeeds, only what changed since then, untracked files included: `t=$(mktemp) && GIT_INDEX_FILE=$t git read-tree HEAD && GIT_INDEX_FILE=$t git add -A && git diff <sha> "$(GIT_INDEX_FILE=$t git write-tree)"; rm -f "$t"`. If nothing changed, say so and stop.
- Otherwise, on a branch ahead of the default branch (`origin/HEAD`, else `main` or `master`): `git diff $(git merge-base HEAD <default>)` (committed and uncommitted) plus untracked files.
- Otherwise, if the branch is ahead of its upstream (`git rev-list --count @{upstream}..HEAD` is above 0): the unpushed commits with uncommitted changes, `git diff @{upstream}`, plus untracked files.
- Otherwise: uncommitted and untracked changes; with none, the last commit (`git show HEAD`).

Say the scope in one line, then start.

## Find

First learn the project's security model: who is trusted, where untrusted input enters, which sanitizing, validation and auth patterns it already uses. Then trace every new path from untrusted input to a sensitive operation, and every place the change departs from those patterns or opens new attack surface. Look for:

- injection: SQL/NoSQL, shell commands, templates, XXE, path traversal, eval, unsafe deserialization
- auth: bypass, privilege escalation, broken sessions or tokens, missing authorization on the server
- crypto and secrets: hardcoded keys, weak algorithms, bad randomness, skipped certificate checks
- web: XSS (in React/Angular only through `dangerouslySetInnerHTML` and the like), SSRF that controls host or protocol
- data exposure: secrets, passwords or PII in logs, responses or debug output

Do not report: DoS or resource exhaustion, rate limits, missing hardening without a concrete exploit, theoretical races, outdated dependencies, memory safety in memory-safe languages, test-only files, docs, log spoofing, regex injection or ReDoS, user content in LLM prompts, missing audit logs, client-side code lacking checks the server does, attacks that need control of env vars or CLI flags. Something reachable only from the local network still counts.

## Verify

Start one subagent per candidate, each with `background: false` (the `subagent` tool is in the `subagents` namespace, called from a codemode script, at most 10 at once with `Promise.allSettled`; if subagents are not available, verify each yourself). Give it the finding, the code locations and the exclusions above. It tries to confirm or refute the attack path, running code or a proof of concept where that settles it, and returns a confidence from 1 to 10 with its reason. Keep findings at 8 or above.

## Report

Reply with the report only, most severe first, or `No vulnerabilities found.`:

```
# Vuln 1: <category>: `file:line`
* Severity: High | Medium
* Confidence: 8-10
* Description: what is wrong
* Exploit: the concrete attack, step by step
* Fix: the change to make
```

High: directly exploitable (RCE, data breach, auth bypass). Medium: needs specific conditions but has significant impact; include it only when it is obvious and concrete.

Then record the reviewed state without touching the index or the working tree, and end your reply with the printed sha:

```sh
t=$(mktemp) && GIT_INDEX_FILE=$t git read-tree HEAD && GIT_INDEX_FILE=$t git add -A && git commit-tree "$(GIT_INDEX_FILE=$t git write-tree)" -p HEAD -m security-review; rm -f "$t"
```

`security-review snapshot: <sha>`
