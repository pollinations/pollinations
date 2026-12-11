---
name: multi-model-work
description: How to combine agents and models (Claude, Codex, Gemini, subagents) for coding, code review and research. Use before fanning work out to parallel sessions or subagents, asking another model for a second opinion, cross-reviewing findings, or picking between competing answers.
---

# Combining agents and models

Extra agents pay off when the work splits into independent parts and a check
can settle disagreements. They multiply token use and add coordination
failures, so use them on purpose.

## When to split

- Start with one agent. Split only when the parts don't depend on each other:
  separate research questions, reviews of separate areas, independent lookups.
  A chain of dependent steps, such as debugging one failure or a design that
  builds on itself, stays with one agent.
- One writer per change. Other sessions research, read or review; two sessions
  never edit the same files or branch at the same time.
- Give each worker a self-contained brief: goal, constraints, decisions already
  made, the files to read, and the output you want. Don't assume it inherits
  your context.

## Second opinions

- Ask for them independently. Every model gets the same brief and the same
  files, and none sees another's answer until all have finished. State goals
  and constraints in the brief, not your own conclusions.
- Models share many mistakes, so agreement between Claude, Codex and Gemini
  doesn't verify a claim. Check every claim a decision rests on against the
  code, a test or a primary source.
- Settle disagreements with evidence: run the test, cite the file and line,
  open the doc. Don't settle them by debate or by vote. Stop after one
  cross-review round unless new evidence warrants another, and change an
  answer only for new evidence or a passing test.
- Report who agreed, and keep any unresolved disagreement in the result
  instead of averaging it away.

## Choosing between candidates

- For code, choose with tests: run each candidate against the same tests, and
  add a failing test for the behaviour in question when none exists. Without a
  test, a model's pick is weak evidence.
- When no test can decide, judge in a fresh session or decide yourself. Use a
  fixed rubric, hide which model wrote each answer, and judge both orders. If
  the verdict flips with the order, report the comparison as unresolved.
- Add another model family only where it brings strengths the first lacks. A
  weaker model in the mix usually lowers quality, and repeated passes of the
  strongest model often beat a mix.

## Reviews

- Review in a fresh context that has the diff and the brief, not the author's
  reasoning.
- Findings are leads. Confirm each against the code before fixing or reporting
  it. Pushing a reviewer for more findings mostly adds false alarms.
- Rerun the tests after applying a reviewer's suggested change. Review can turn
  a correct answer into a wrong one.

## Cost

Use extra passes for decisions that are costly to get wrong: merges, billing,
auth and security, quest verdicts, and research that drives a decision.
Routine edits and lookups get one agent. When a multi-model routine recurs,
compare it with one strong agent now and then, and drop passes that add
nothing verified.

## Running it here

Run the passes in the background in parallel, read-only, with each answer
written to its own file. Before reconciling, check that each run exited
cleanly and its file is not empty. The session that owns the task reconciles.

- Codex: `codex exec -s read-only -C <dir> -o codex.md - < brief.md`
  (add `--skip-git-repo-check` outside a repo). Use one stdin source only:
  adding `</dev/null` after the brief hands Codex an empty prompt.
- Gemini through Antigravity: `agy -p "Read /abs/brief.md with read_file() and follow it. Answer directly; do not write files." --add-dir <dir> </dev/null > gemini.md`.
  Don't add `--mode plan`; it blocks file reads.
- Claude: `claude -p --permission-mode plan < brief.md > claude.md`.
