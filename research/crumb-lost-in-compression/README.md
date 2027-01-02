# Lost in Compression: does a coding agent still find the bug when its shell output is compressed?

A research study by Pollinations.ai, run with [Crumb](https://github.com/elixpo/crumb.elixpo), the open-source coding agent built on Pollinations.

- **Authors:** Ayushman Bhattacharya and Nihal Gazi (Pollinations.ai), Anwesha Chakraborty (Elixpo)
- **Status:** design registered on 2 Jan 2027, before any run. Runs and results follow in a second PR.
- **Target:** arXiv (cs.SE, cross-listed to cs.AI) in January 2027. Data and traces will go on the Pollinations Hugging Face org under p-research.
- **Funding:** Pollinations funds the compute with Quest credits.

## The problem

Coding agents spend most of their input tokens reading tool output: test runs, build logs, linters. To save tokens, agent harnesses compress that output before the model sees it. They cut it to its head and tail, rewrite commands through tools like RTK, summarise it with a second model, or filter it for "problem lines".

Compression saves money, but it can also delete the one line that explains a failure. Earlier work compares compression methods by pass rate and token count, or scores what survives offline in a single turn. As far as we know, no study has measured whether the fault evidence survives in the observation the agent actually sees during a multi-step task, or what the agent pays when it doesn't: does it fail, spend extra calls recovering, or fix the wrong file?

## Why this matters to Pollinations

- **Cost per solved task.** Compression is one of the main levers on how much pollen a coding task costs. This study measures what each method saves and what it risks, on Pollinations models.
- **A benchmark for Pollinations models.** The same setup can later run across the tool-calling models in the Pollinations catalog, showing pass rate and pollen per solved task.
- **Research under Pollinations' name.** The paper, data and scripts are credited to Pollinations and published openly.

## Research questions

1. **RQ1.** How much fault evidence (failing test names, error messages, file and line, the file a correct fix edits) does each compression method lose in what the agent sees?
2. **RQ2.** When evidence is lost, is the cost paid in failures, in recovery (extra tool calls and tokens), or in wrong diagnoses? Does the answer change when the agent can read the raw output back?
3. **RQ3.** Does keeping the evidence predict success better than the number of tokens shown?

## Design

A controlled experiment with two factors:

| Factor | Levels |
|---|---|
| Compression | `none` (raw output), `truncate` (head and tail, 10 KiB), `rtk` (RTK v1.4.0, pinned), `summary` (one request to GPT-6 Luna), `diagnostic` (Crumb's problem-line filter) |
| Recoverability | R+ (a raw copy can be read back) or R− (only what was shown) |

- **Tasks:** 52 fixed, outcome-graded tasks from Crumb's eval suite, frozen at tag `paper-a-evals-v1`. 20 carry fault evidence. In 5 of them, a single error line sits half way through 44–134 KB of output, past every compression budget.
- **Model:** Crumb's default pack on Pollinations. GPT-6.2 Sol writes code and GPT-6 Luna routes and summarises.
- **Runs:** 5 × 2 cells × 52 tasks × 3 paired repeats = 1,560 agent attempts, run in GitHub Actions from the frozen tag.
- **Measures:** evidence recall at first exposure, pass rate, recovery cost (tool calls and tokens against `none`), and misdiagnosis (first edit in a file that isn't at fault).

## Hypotheses (fixed in advance)

- **H1.** `rtk` and `diagnostic` each cut tokens by at least 40% against `none`, and lose no more than 3 points of pass rate when raw output can be read back.
- **H2.** Without raw output to read back, `truncate`, `summary` and `rtk` lower the pass rate on the five long-output tasks. With it, they don't (a null prediction, stated in advance).
- **H3.** Evidence recall predicts a pass better than tokens shown does.

The full plan is in [PREREGISTRATION.md](PREREGISTRATION.md): the statistics (paired McNemar and Wilcoxon tests, cluster bootstrap, Holm correction), the exclusion rules, and the limits stated in advance.

## Budget

About 1,560 attempts at roughly $0.01–0.02 each on the default pack, plus a pilot and re-runs of failed cells.

## What comes next

A second PR adds:
- the benchmark configuration;
- the pilot results;
- the analysis scripts and evidence labels;
- reproduction steps.

The paper and its data follow once the runs are done.
