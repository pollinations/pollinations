# Pre-registration: Paper A, "Lost in Compression" (v1, arXiv version)

Status: **registered** on 2 Jan 2027, before any run. This is a copy of the registered note with its amendments. The original is kept in the authors' signed git history (commit `c8ab83b`, amendments `5ceefdd`, `6c0a98d` and later).

- Registered at commit: `c8ab83b` (see Amendment 1)
- Date: 2027-01-02
- Authors: Ayushman Bhattacharya, Nihal Gazi (Pollinations.ai) and Anwesha Chakraborty (Elixpo)

## 1. Research questions

- **RQ1.** How much fault evidence does each compression strategy lose in the observation the agent actually sees?
- **RQ2.** When evidence is lost, is the cost paid in failures, in recovery (extra calls and tokens), or in wrong diagnoses? Does that depend on whether the raw output can be re-read?
- **RQ3.** Does diagnostic recall predict success better than token count? Next-action preservation is deferred to the extended version (see §8).

## 2. Design (v1 scope)

**Instrument.** Crumb built from branch `feat/eval-summary-recovery`, at the frozen commit `TBD`. The build contains `a672b6e3`, `08df83ec` and `aa945ab7`. RTK is the pinned release **rtk-oss v1.4.0** (`rtk-oss-x86_64-unknown-linux-musl.tar.gz`, SHA-256 `73a40ba6c7a1c4d2dc92f59976dfb043203e52d714d20efc906297a254a7a838`). `evals.yml` installs it only for the `rtk` condition (commit `83062ebd`), so RTK being on PATH changes no other condition.

**Factor 1: compression** (`CRUMB_EVAL_COMPRESSION`). It applies to `run_shell` and `run_shell_outside_sandbox` output only. Each condition is studied as shipped.

| Level | Definition as implemented |
|---|---|
| `none` | The unreduced baseline: redaction only, with shell results cut only at a 256 KiB safety ceiling (commit `663215cc`) |
| `truncate` | Redaction, then a plain head and tail within 10240 bytes |
| `rtk` | `rtk rewrite` at the pinned RTK version, then redaction only |
| `summary` | Output over 10240 bytes goes in one request to the model pack's router model, `openai/gpt-6-luna`. The request carries at most 48 KiB of head and tail and asks for at most 10240 characters. The prompt is generic. If the model gives no answer, the output is truncated and the log records this. |
| `diagnostic` | Crumb's filter without RTK, plus the default harness shell shaping: a 12 KiB cut with up to 2 KiB of problem lines from the cut middle |

Harness constants in every cell:
- 1 MiB capture per stream
- 32 KiB per tool result, except `none`'s shell results (256 KiB)
- results older than the last two tool rounds shrink to 1 KiB
- a repeated identical result is replaced by a note

In `truncate`, `rtk` and `summary`, a shell result gets a plain head and tail at 32 KiB, with no problem lines added back. `none` shows every shell output whole up to 256 KiB, including all five long-output outputs (44–134 KB). It therefore costs more tokens than the reduced conditions; that cost is the expected price of the baseline, and it is measured, not corrected.

**Factor 2: recoverability** (`CRUMB_EVAL_RECOVERABLE`):
- **R+** (`true`):
  - A redacted copy of each output the condition reduced is saved to a per-attempt folder.
  - The shown output ends with `[full output: <path> (<n> bytes); read parts of it with sed -n or grep]`.
  - In `rtk`, RTK's tee file plays this role, and `rtk bypass`/`proxy`/`recall` work as usual.
  - `diagnose_last_failure` can return raw tails.
- **R−** (`false`):
  - No copy is saved, and `RTK_TEE=0` and `RTK_RECALL=0` are set.
  - `rtk bypass`, `rtk proxy` and `rtk recall` are refused.
  - `diagnose_last_failure` returns only what the model was shown.

In both arms, re-running a command or running a narrower command is allowed. It is counted as a recovery action (§3), not treated as a confound.

**Tasks.** The 52 scenarios of Crumb's `evals/` at commit `2b357330`, frozen at tag `TBD`. 20 carry fault evidence, and 5 of those are **long-output tasks**:
- `error-in-long-output` (read-only: name the failing file and the reason)
- `fix-failure-in-long-check-log`
- `fix-traceback-in-long-build-log`
- `fix-error-in-long-request-replay`
- `fix-error-among-lint-warnings`

**Why the long-output tasks exist.** In each, a single error line sits about half way through 44–134 KB of output. That places the evidence beyond the 10,240-byte truncation budget, and beyond the 32 KiB result cap of the reduced conditions; `none` shows it whole. The four fix tasks (67–134 KB) also exceed the summariser's 48 KiB input; `error-in-long-output` (44 KB) does not. Without such tasks almost no output is long enough for compression to act on.
- The four fix tasks were added for this study **before any run** (commit `2b357330`).
- Each is graded by the fixed command passing and by its harness script staying unchanged.
- Each was checked to fail as shipped and to pass when fixed.
- Their labels are hand labels (`"source": "hand"`).

**Model.** Crumb's built-in default model pack through Pollinations: coder `openai/gpt-6.2-sol`, router (and summariser) `openai/gpt-6-luna`. The model is fixed in v1.

**Runs.** 10 GitHub Actions dispatches of `.github/workflows/evals.yml`, one per cell, with `repeat=3`:
- 5 conditions × 2 arms × 52 scenarios × 3 repeats = **1,560 attempts**
- the cells run one after another (the workflow's concurrency group), in a randomised order with seed `TBD`, over as short a period as possible
- `RUNS.md` lists the commands

**Budget fallback (registered now):** if the budget allows only one repeat, run `repeat=1` (520 attempts). Report it as such and treat all inferential results as exploratory. This decision is made before the first dispatch and recorded as an amendment.

**Out of scope for v1** (extended version): the SWE-bench Verified subset, additional and open-weights models, Terminal-Bench, next-action preservation, the filter without shaping as an ablation, and a learned-pruner reference.

## 3. Measures

**Fault-evidence set E per scenario** (`analysis/evidence/<scenario>.json`):
- failing test names
- error strings
- file:line locations
- the fault files a correct fix edits

`analysis/derive_evidence.py --run` drafts the labels by running each fault scenario's failing command once on the seed files. The authors review each label against the CI runner's Python and Node versions before registration. Scenarios with `"fault": false` count for pass rate and tokens only.

**Available / shown.** An item is *available* in a shell call if it occurs in `shell.raw_text`. It is *shown* if it occurs in `observation`, minus the raw-copy pointer. Matching is substring containment after normalising ANSI codes, whitespace and path prefixes. A location matches when the file's base name and the line number appear on one line.

**Recall at first exposure (primary for RQ1).** For each item available before the first file edit, take the first shell call in which it is available, and ask whether it was shown there. An attempt's recall = items shown at first exposure / items available. Attempts with no available item are left out of RQ1.

An item not shown at first exposure is **lost**. A later call that shows it **recovers** it.

**Pass.** The scenario's outcome checks.

**Recovery cost (co-primary).** The paired difference from `none` in the same arm, scenario and repeat index, in:
- (a) tool calls
- (b) tokens, including the summariser's tokens

Tokens are reported in total, and with cached input tokens removed. The runner records input plus output tokens per attempt; that total is used.

**Recovery actions (secondary).** Calls classified by the rules in `analysis/analyze.py` (`process_measures`):
- a command identical to an earlier one in the attempt, or an earlier command piped into a filter
- reading a saved raw copy
- `rtk bypass`, `proxy` or `recall`
- `diagnose_last_failure`
- `check_background`

**Misdiagnosis (secondary).** The first file edited with `write_file` or `edit_file` is not a fault file.

**Outcome of lost evidence.** Each attempt with a lost item gets exactly one label, assigned in this order:
1. misdiagnosis: the first edit hits a non-fault file before any lost item is recovered
2. recovery: a later call shows a lost item
3. failure: the attempt fails without recovering
4. absorbed: the attempt passes without ever seeing the lost item

**Exposure (secondary).** The share of shell observations whose shown text differs from the raw text, reported per cell.

## 4. Hypotheses

- **H1.** `rtk` and `diagnostic` each cut tokens by ≥ 40% against `none` (paired median reduction). Each is also non-inferior to `none` in pass rate in R+, with a **non-inferiority margin of 3 percentage points**.
- **H2.** In R−, `truncate`, `summary` and `rtk` each lower pass rate against `none` on the **five long-output tasks** listed in §2. This task set is fixed now, before any run, and is not chosen from the data. In R+ we expect **no difference beyond the margin**. This null prediction is stated in advance.
  - With 5 tasks × 3 repeats, each H2 test has at most 15 pairs, so only large effects are detectable.
  - `none` shows all five outputs whole (256 KiB ceiling), so the baseline has the evidence in view.
- **H3.** Recall predicts pass better than the mean number of tokens shown per shell call (AUC). Recall also correlates more strongly with recovery actions (Spearman ρ). The orientation is fixed in advance: higher recall and more shown tokens predict a pass, while lower recall and fewer shown tokens predict more recovery.

## 5. Analysis plan

Implemented in `analysis/analyze.py`, committed with this note and tested on synthetic data (`analysis/test_analyze.py`).

- **Pairs:** (scenario, repeat index) within an arm; each condition against `none`.
- **Pass:** exact McNemar test (two-sided binomial on discordant pairs).
- **Tool calls and tokens:** Wilcoxon signed-rank test, zeros dropped. It is exact via SciPy when SciPy is installed, and otherwise a normal approximation with tie correction. The output records which was used.
- **CIs:** 95% cluster bootstrap over scenarios, with 10,000 resamples and seed 20270102.
- **H1:** non-inferiority holds if the one-sided 95% lower bound of (pass − pass_none) is > −3 pp. The token criterion holds if the 95% CI lower bound of the median reduction is ≥ 40%.
- **H2:** McNemar test on the five long-output tasks in R−, one test per condition (`LONG_OUTPUT_SCENARIOS` in `analyze.py`).
- **H3:**
  - the AUC of recall against the AUC of mean shown tokens per shell call
  - a one-sided bootstrap p for AUC(recall) − AUC(tokens) > 0
  - Spearman ρ with recovery actions
- **Multiplicity:** Holm across the family:
  - H1: `rtk` and `diagnostic` (McNemar)
  - H2: `truncate`, `summary` and `rtk` (McNemar, R−)
  - H3: the AUC difference

  α = 0.05.
- **Sensitivity:** a mixed-effects logistic model, pass ~ condition × arm + (1 | scenario), via statsmodels' binomial Bayesian mixed GLM when it is installed; otherwise it is reported as skipped. The model is fixed in v1.
- **Exploratory, labelled as such:** per-type recall, per-scenario results, and summariser cost.

## 6. Exclusion and rerun rules

1. **Leaks (raw output read outside the manipulation):** the sandbox lets agent commands read `/tmp`, so the R− arm cannot technically stop an agent reading raw output there. Any attempt whose shell commands touch the observation-log folder (`crumb-eval-observations-*`) or another attempt's raw-copy folder (`crumb-eval-raw-*`, other than its own copy folder named in its pointers) is **excluded together with its pairs**. The count is reported per cell. This rule applies in both arms and is implemented in `analyze.py` (`process_measures`, `leaks`).
2. **Runner token cap:** attempts marked `skipped: run budget … spent` are infrastructure exclusions, and their pairs drop out. To avoid this, the `CRUMB_EVAL_MAX_TOKENS` repository variable is set high enough for a full cell.
3. **Infrastructure failures:** provider errors or a harness crash before the first model response. The cell is re-dispatched once for the affected scenarios only (`only` input). Persistent failures are excluded pairwise and reported.
4. **Model mismatch:** attempts whose reported model is not in the pinned pack are reported. The primary analysis keeps them, because the pack's routing can answer with either model; a sensitivity analysis drops them.
5. **RQ1 only:** attempts with no available evidence item.
6. **Budgets:** an attempt stopped by a scenario's own token or round budget counts as a fail.
7. No other exclusions. No attempt is excluded because of its result.

## 7. Pilot

An optional single dispatch of one cell with `repeat=1` checks the pipeline end to end (logs, `raw_text`, labels, analyze.py). The pilot is not analysed for the hypotheses.

## 8. Known limits stated in advance

- Outside the five long-output tasks, most scenario outputs are short, so exposure to compression is expected to be low. We report exposure per cell. We do not add scenarios after seeing results.
- The long-output tasks are synthetic, with one error line each. Real logs can carry several scattered signals.
- Findings expected as shipped, not changes:
  - (a) `diagnostic`'s problem-line keywords (error, failed, panicked, fatal, exception) do not match `FAIL check_0731 …` in `fix-failure-in-long-check-log`, so `diagnostic` may lose that line.
  - (b) `rtk rewrite` acts only on commands RTK recognises and may leave plain `python3 …` commands unchanged; on those calls `rtk` behaves like `none`. We report the rewrite rate (share of logged `rtk`-cell shell commands starting with `rtk `) overall, on the long-output tasks, and per task.
- The sandbox can read `/tmp`, hence exclusion rule 1.
- `diagnostic` bundles the filter with the harness's problem-line shaping.
- `none` is the unreduced baseline up to 256 KiB per shell result; it needs no raw copy, so its two arms differ only in `diagnose_last_failure`.
- Next-action preservation (CoACT) is not measured in v1, because the replay tool is not built.

## Amendments

(none)

## Amendment 1 (2027-01-02, before any dispatch)

- Registered at commit `c8ab83b` (2027-01-02).
- Frozen instrument: Crumb commit `217cbc63`, tag `paper-a-evals-v1`. This fills the `TBD`s in §1 and §2. The commits after `2b357330` change no scenario: `663215cc` (the 256 KiB `none` ceiling, already described in §1), `6bfc9759` (a raw copy is kept only when the shown output is shorter) and `217cbc63` (CI concurrency).
- Cells run **in parallel**, not one after another: each cell now has its own concurrency group (`217cbc63`). So time of day cannot line up with condition, and no run order or seed is needed. This replaces the ordering bullet in §3.
- Dispatch is split between the two authors (cells 1–5 and 6–10 in `RUNS.md`). All ten are dispatched from the same tag in the same repository, with the same key and runners.
- Pilot (§7): two cells instead of one, `none`/R− and `rtk`/R+, `repeat=1`, restricted to the five long-output tasks. These are the costliest path and the only condition that installs a tool. Pilot results are not analysed and are kept out of `analysis/runs`.
- Second author: Nihal (details to follow).

## Amendment 2 (2027-01-02, before any dispatch)

- Affiliation: both papers are affiliated with Pollinations.ai, which provides the models used in this study. Pollinations funds the compute for the runs with Quest credits, paid through two research PRs to `pollinations/pollinations`: this proposal, then the benchmark setup and pilot results. The paper states both the affiliation and the funding.
- Correction to Amendment 1: the ordering bullet it replaces is in §2 ("Runs"), not §3.
- Pilot credits: the pilot runs after the first research PR is merged, on the credits it pays.

## Amendment 3 (2027-01-02, before any dispatch)

- Authors: Ayushman Bhattacharya (Pollinations.ai), Nihal Gazi (Pollinations.ai and Elixpo) and Anwesha Chakraborty (Elixpo).
