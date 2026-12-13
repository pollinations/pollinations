# Weaver · Project Manager

Weaver sets Area and Priority on every issue and PR in the Dev project. Everything it needs lives in this folder:

| File | Role |
|---|---|
| `system-prompt.md` | The policy: the one definition of areas and priorities |
| `agent.json`, `config.sh` | The hosted agent's saved configuration, assembled from the prompt |
| `organizer.py`, `run.sh` | Collect each item's facts, ask hosted Weaver, check the answer and write it to GitHub |
| `test_organizer.py` | Tests for the organizer and the saved configuration |

`.github/workflows/repo-weaver.yml` runs the organizer when an issue or PR opens, and again whenever it changes: title or body edited, reopened, a draft marked ready, or a new comment from a person. New commits don't trigger it. It also runs daily for dated drafts, and on manual dispatch for one item (`dry_run` logs without writing). Runs for one item never overlap; while one runs, only the newest waiting run is kept.

Weaver only answers; the organizer makes every write. It also applies the fixed rules: a paying customer's Community item is at least High (private `paid_customers` Tinybird list; the reason is never written to GitHub), a dated draft within a week of its date is at least High, app submissions get Low, census responses and polls are skipped, rewards are announced on opening, and the workflow assigns each new PR to its author before classifying. If Weaver is unavailable, the item is skipped without writes.

Weaver is a private prompt agent owned by `polli@pollinations.ai` (GitHub user `pollinations-ai`), callable as `community/pollinations-ai/weaver`, listing `636a81d6-12e5-4379-9b98-1054bc44982b`. The organizer's inference key belongs to the same account, which is what lets it call a private agent. Managed agents reject JSON mode, so the request asks for JSON in the prompt and the organizer validates the fields.

## Release a policy change

1. Edit `system-prompt.md`. It must stay under 8,000 characters and keep its Area headings; the organizer reads the Area names from them.
2. Regenerate the manifest: `bash services/agents/weaver/config.sh assemble > /tmp/weaver-agent.json && cp /tmp/weaver-agent.json services/agents/weaver/agent.json`. CI checks that both files agree.
3. Before merging, add any new Dev field options; keep old ones until running jobs finish.
4. After merge, update the saved agent from `main` with an owner session that has `account:keys`, then verify it:

```bash
set -euo pipefail
id=636a81d6-12e5-4379-9b98-1054bc44982b
config=$(mktemp)
trap 'rm -f "$config"' EXIT
bash services/agents/weaver/config.sh assemble > "$config"
polli --json agents update "$id" --config "$config"
polli --json agents get "$id" | bash services/agents/weaver/config.sh verify "$id" community/pollinations-ai/weaver
```

5. Dispatch **Repo / Weaver** with an issue or PR number and `dry_run` on, and check the `DRY-RUN` line. An updated listing can take a few minutes to serve (#19013).
