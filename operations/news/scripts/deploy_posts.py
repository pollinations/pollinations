#!/usr/bin/env python3
"""Post every PR merged into main or master to Discord once it ships, once.

    python deploy_posts.py --production CHECKOUT [--preview]

PRs reaching production, and PRs merged into master, are saved in posts/discord/prs/held.json
with their branch's scan cursor before sending. Each stays held until every affected service
has successfully deployed it: a production deployment of a commit containing it, or for master
the legacy cache deployment of each Worker it changes, from a run that resolved master after
the merge. Production promotions are not posted.
A rerun skips sent PRs through the existing delivery record. Use --preview to inspect
readiness without writing records or sending anything.
"""

import argparse
import base64
import json
import re
import subprocess
import sys
import time
from fnmatch import fnmatchcase
from functools import cache
from pathlib import Path

import requests
import yaml

from common import (
    GITHUB_API_BASE,
    NEWS_BRANCH,
    POSTS_REL_DIR,
    PROMPTS_DIR,
    _github_headers,
    call_pollinations_api,
    generate_image,
    get_env,
    get_repo_root,
    github_api_request,
    retry_transient,
    load_prompt,
    pr_context,
    prompt_text,
    safe_truncate,
)
from deliver import deliver, send_discord, read_news, github as write_news
from posts import fill, read_post
from prs import analyze_pr, app_for, dev_fields, fetch_pr_files

# The PR that replaced the merge-time posts: PRs merged before it were posted when they merged.
CUTOVER_PR = 17666
WORKFLOWS = {
    "deploy-cloudflare-production.yml": None,
    "deploy-website-cloudflare.yml": "deploy",
    "deploy-applications.yml": None,
    "deploy-e2b-templates.yml": "build",
    "deploy-portkey-cloudflare.yml": "deploy",
}
# Deploys master's two cache Workers when run by hand; one check job resolves the revision.
LEGACY = "deploy-legacy-caches.yml"
RESOLVE = "Resolve the protected master branch once for both Workers"
PRS_DIR = f"{POSTS_REL_DIR}/discord/prs"
HELD_PATH = f"{PRS_DIR}/held.json"
POST = read_post(PROMPTS_DIR / "posts/discord/pr.md")
# The only pages a post may link to, besides the app it adds.
PAGES = {
    "API docs": "https://gen.pollinations.ai/docs",
    "Models": "https://enter.pollinations.ai/models",
    "My Models": "https://enter.pollinations.ai/my-models",
    "My Apps": "https://enter.pollinations.ai/my-apps",
    "API keys": "https://enter.pollinations.ai/keys",
    "Balance": "https://enter.pollinations.ai/pollen",
    "Quests": "https://enter.pollinations.ai/quests",
    "Sandboxes": "https://enter.pollinations.ai/sandboxes",
    "Activity": "https://enter.pollinations.ai/activity",
    "Account": "https://enter.pollinations.ai/account",
    "News": "https://enter.pollinations.ai/news",
}
LINK = re.compile(r"\[([^\]]+)\]\(<?([^)>\s]+)>?\)")
PROJECT_QUERY = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    projectItems(first: 10) { nodes {
      project { id }
      area: fieldValueByName(name: "Area") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
      source: fieldValueByName(name: "Source") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    } }
  } }
}"""


def github(path: str, **params):
    repository = get_env("GITHUB_REPOSITORY")
    headers = _github_headers(get_env("GITHUB_TOKEN"))
    url = f"{GITHUB_API_BASE}/repos/{repository}/{path}"
    response = retry_transient(
        lambda: github_api_request("GET", url, headers=headers, params=params)
    )
    response.raise_for_status()
    return response.json()


def pages(path: str, key: str, **params):
    page = 1
    while True:
        items = github(path, per_page=100, page=page, **params)[key]
        yield from items
        if len(items) < 100:
            break
        page += 1


@cache
def includes(commit: str, head: str) -> bool:
    return commit == head or github(f"compare/{commit}...{head}")["status"] in ("ahead", "identical")


def required_targets(files: list[str], root: Path | None = None) -> list[str]:
    """Use the deployment workflows' filters and the applications' own discovery."""
    root = root or Path(get_repo_root())
    required = []
    for workflow, job in WORKFLOWS.items():
        config = yaml.load((root / ".github/workflows" / workflow).read_text(), Loader=yaml.BaseLoader)
        filters = {job: config["on"]["push"]["paths"]} if job else {}
        if workflow == "deploy-cloudflare-production.yml":
            step = next(step for step in config["jobs"]["changes"]["steps"] if step.get("id") == "filter")
            # A filter key such as infra_watch names the deploy-infra-watch job;
            # the workflow's job ids use hyphens throughout. zonos_image is a step
            # inside deploy-zonos ("Publish private ZONOS"), not its own job.
            jobs = {"zonos_image": "zonos"}
            filters = {}
            for service, patterns in yaml.safe_load(step["with"]["filters"]).items():
                target = f"deploy-{jobs.get(service, service).replace('_', '-')}"
                filters.setdefault(target, []).extend(patterns)
        for target, patterns in filters.items():
            if any(fnmatchcase(file, pattern) for file in files for pattern in patterns):
                required.append(f"{workflow}:{target}")
    # Reuse the exact manifest/watch matching that deploy-applications and Cloudflare run.
    script = """const {discover, selectChanged} = require('./operations/infrastructure/deployment/discover.cjs');
const files = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(selectChanged(discover('all'), files)));"""
    apps = json.loads(subprocess.run(["node", "-e", script], input=json.dumps(files),
                                    text=True, capture_output=True, check=True, cwd=root).stdout)
    for app in apps:
        if app["name"] == "infra-watch":
            continue  # the Cloudflare production infra_watch filter adds its deploy-infra-watch target
        workflow = ("deploy-cloudflare-production.yml" if app["name"].endswith("-mcp")
                    else "deploy-applications.yml")
        target = app.get("deploymentId", app["path"])
        required.append(f"{workflow}:Deploy {target}")
    return sorted(required)


def legacy_targets(files: list[str]) -> list[str]:
    """The master cache Workers a PR changes; both bundle shared/."""
    return [f"{LEGACY}:deploy ({worker})" for worker in ("image", "text")
            if any(file.startswith((f"{worker}.pollinations.ai/cloudflare-cache/", "shared/")) for file in files)]


def commit_pr_number(message: str) -> int | None:
    """The PR a commit names, for a squash or merge commit GitHub didn't link to one."""
    subject = message.splitlines()[0] if message else ""
    match = re.search(r"\(#(\d+)\)\s*$", subject) or re.match(r"Merge pull request #(\d+)", subject)
    return int(match[1]) if match else None


def discover(state: dict, cursor: str, base: str, head: str, start: str, cutover: dict, targets) -> None:
    """Advance one branch's cursor and hold its new PRs atomically; failed sends never lose a PR."""
    since = state.get(cursor) or start
    if not includes(since, head):
        if not state.get(cursor):
            return  # the cutover is on main but hasn't reached production
        raise ValueError(f"{cursor} no longer contains the saved news cursor; inspect the rollback")
    commits = pages(f"compare/{since}...{head}", "commits") if since != head else []
    # GitHub usually links a commit to the PR that brought it, whether it was squashed, rebased
    # or merged; the base check leaves out production promotions. It can miss a squash commit
    # (#20599 on master never linked), so fall back to the "(#N)" the commit names. Matching the
    # PR's merge SHA keeps an unrelated "#N" in a message from posting another PR as this one.
    numbers = set()
    for commit in commits:
        linked = [pr for pr in github(f"commits/{commit['sha']}/pulls")
                  if pr["base"]["ref"] == base and pr["merged_at"]]
        if linked:
            numbers.update(pr["number"] for pr in linked)
            continue
        named = commit_pr_number((commit.get("commit") or {}).get("message", ""))
        if named is None:
            continue
        try:
            pr = github(f"pulls/{named}")
        except Exception as error:  # noqa: BLE001 - the number may name an issue, not a PR
            response = getattr(error, "response", None)
            if response is not None and response.status_code == 404:
                continue
            raise
        if (pr["base"]["ref"] == base and pr["merged_at"]
                and pr["merge_commit_sha"] == commit["sha"]):
            numbers.add(named)
    for number in sorted(numbers):
        pr = github(f"pulls/{number}")
        if pr["base"]["ref"] != base or (pr["merged_at"] or "") < cutover["merged_at"]:
            continue
        _, files = fetch_pr_files(get_env("GITHUB_REPOSITORY"), str(number), get_env("GITHUB_TOKEN"))
        state["held"][str(number)] = {
            "merge_sha": pr["merge_commit_sha"], "merged_at": pr["merged_at"], "required": targets(files),
        }
    state[cursor] = head


def resolved_at(jobs: list[dict]) -> str | None:
    """When the run resolved the master revision both deploy legs check out."""
    for job in jobs:
        for step in job.get("steps", []):
            if step["name"] == RESOLVE and step["conclusion"] == "success":
                return step.get("started_at")
    return None


def deployed(workflow: str, jobs: list[dict]) -> dict[str, str]:
    """The targets a run deployed, each with when the run found the code it shipped."""
    succeeded = [job for job in jobs if job["conclusion"] == "success"]
    if workflow == LEGACY:
        # Both legs check out the revision the check job resolved once, so only a resolution
        # started after the merge ships the PR. Without its timing, release nothing.
        resolved = resolved_at(jobs)
        if not resolved:
            return {}
        # A rollback run deploys an old version: only "Deploy master" ships master.
        return {f"{workflow}:{job['name']}": resolved for job in succeeded
                if any(step["name"] == "Deploy master" and step["conclusion"] == "success"
                       for step in job.get("steps", []))}
    targets = {f"{workflow}:{job['name']}": job.get("started_at") for job in succeeded}
    targets.update({f"{workflow}:{step['name']}": job.get("started_at") for job in succeeded
                    for step in job.get("steps", []) if step["conclusion"] == "success"
                    and step["name"].startswith("Deploy ")})
    return targets


def waiting_for(held: dict) -> dict[str, list[str]]:
    """Find successful deployment jobs containing each held PR, without an age cutoff."""
    # Older held entries saved the paths-filter key instead of the Actions job ID.
    old_target = "deploy-cloudflare-production.yml:deploy-infra_watch"
    job_target = "deploy-cloudflare-production.yml:deploy-infra-watch"
    obsolete_targets = {
        "deploy-applications.yml:deploy-infra_watch",
        "deploy-applications.yml:deploy-infra-watch",
        "deploy-applications.yml:Deploy infra-watch",
    }
    waiting = {
        number: {job_target if target == old_target else target for target in pr["required"]
                 if target not in obsolete_targets
                 and not (target.startswith("deploy-applications.yml:Deploy ")
                          and target.rsplit("/", 1)[-1] == "infra-watch")}
        for number, pr in held.items()
    }
    for workflow in [*WORKFLOWS, LEGACY]:
        pending = {number for number, targets in waiting.items()
                   if any(target.startswith(workflow + ":") for target in targets)}
        if not pending:
            continue
        earliest = min(held[number]["merged_at"] for number in pending)
        # Production deploys run on production; the legacy one is dispatched from main or production.
        branch = {} if workflow == LEGACY else {"branch": "production"}
        # Unfinished runs too: right after a run completes, GitHub's completed filter can still miss it.
        for run in pages(f"actions/workflows/{workflow}/runs", "workflow_runs", **branch):
            if workflow == LEGACY:
                # A legacy run ships the revision its check job resolved, so a run
                # resolved before the merge cannot ship it; one finished before cannot either.
                if run["status"] == "completed" and run["updated_at"] < earliest:
                    continue
            elif run["created_at"] < earliest:
                # A production run deploys its own commit, so an older run cannot
                # contain a PR merged later. There is no age limit.
                break
            targets = deployed(workflow, list(pages(f"actions/runs/{run['id']}/jobs", "jobs", filter="latest")))
            for number in list(pending):
                pr = held[number]
                if workflow == LEGACY:
                    # The check job's resolution start is the run's deploy timestamp.
                    waiting[number] -= {target for target, started in targets.items() if started >= pr["merged_at"]}
                elif waiting[number] & targets.keys() and includes(pr["merge_sha"], run["head_sha"]):
                    waiting[number] -= targets.keys()
                if not any(target.startswith(workflow + ":") for target in waiting[number]):
                    pending.remove(number)
            if not pending:
                break
    return {number: sorted(targets) for number, targets in waiting.items()}


def save_state(state: dict, sha: str | None) -> str:
    """One queued workflow owns this file; a conflicting writer must not be overwritten."""
    payload = {
        "message": "news: update held deployment posts",
        "content": base64.b64encode(json.dumps(state, indent=2).encode()).decode(),
        "branch": NEWS_BRANCH,
        **({"sha": sha} if sha else {}),
    }
    response = retry_transient(lambda: write_news("PUT", HELD_PATH, json=payload))
    response.raise_for_status()
    return response.json()["content"]["sha"]


def dev_project(number: int) -> dict:
    """The PR's Area and Source, as set on the Dev project."""
    owner, name = get_env("GITHUB_REPOSITORY").split("/")
    response = github_api_request(
        "POST", f"{GITHUB_API_BASE}/graphql", headers=_github_headers(get_env("DEV_PROJECT_TOKEN")),
        json={"query": PROJECT_QUERY, "variables": {"owner": owner, "name": name, "number": number}},
    )
    payload = response.json()
    if response.status_code != 200 or payload.get("errors"):
        raise RuntimeError(f"Dev project fields of #{number}: {response.status_code} {payload.get('errors')}")
    return dev_fields(payload["data"]["repository"]["pullRequest"])


def links_for(app: dict) -> dict:
    return {**PAGES, **({app["app_name"]: app["app_url"]} if app else {})}


def message(pr: dict, text: str, app: dict, fields: dict) -> dict:
    """The post: one card titled with the PR's change, the text's bullets with known links only,
    a line of labels (Area, PR, change counts), the picture, and the author and merge time."""
    title, _, rest = text.strip().partition("\n")
    # A trailing slash added or dropped by the writer still matches.
    allowed = {url.rstrip("/") for url in links_for(app).values()}
    rest = LINK.sub(lambda m: m[0] if m[2].rstrip("/") in allowed else m[1], rest.strip())
    if app and app["app_url"].rstrip("/") not in rest:
        rest += f"\n\n🔗 [{app['app_name']}]({app['app_url']})"
    # Inline code is the only text with a background that Discord gives a card.
    labels = " ".join(f"`{label}`" for label in (fields.get("area"), f"PR #{pr['number']}") if label)
    additions, deletions, files = pr.get("additions"), pr.get("deletions"), pr.get("changed_files")
    if None not in (additions, deletions, files):
        labels += f" 🟢 `+{additions:,}` 🔴 `−{deletions:,}` `{files:,} {'file' if files == 1 else 'files'}`"
    embed = {
        "title": safe_truncate(title.strip("#* "), 256),
        "url": pr["html_url"],
        "description": "\n\n".join(filter(None, (safe_truncate(rest.strip(), 3900), labels))),
        "image": {"url": "attachment://image.jpg"},  # the picture send_discord uploads, under the text
        "footer": {"text": pr["user"]["login"], "icon_url": pr["user"]["avatar_url"]},
        "timestamp": pr["merged_at"],
    }
    # A field the PR lacks is left out, never sent empty or guessed.
    return {"embeds": [{key: value for key, value in embed.items() if value}], "allowed_mentions": {"parse": []}}


def prepare_post(pr: dict, token: str, webhook: str):
    """Write the PR's note, the post from the note and the picture from the note's prompt,
    and return the call that sends it."""
    repository = get_env("GITHUB_REPOSITORY")
    changes, files = fetch_pr_files(repository, str(pr["number"]), get_env("GITHUB_TOKEN"))
    app = app_for(pr["head"]["ref"], files) or {}
    fields = dev_project(pr["number"])
    author = pr["user"]["login"]
    note = analyze_pr({
        "number": pr["number"], "title": pr["title"], "body": pr["body"], "author": author,
        "labels": [label["name"] for label in pr["labels"]], "branch": pr["head"]["ref"],
        "base": pr["base"]["ref"], **fields,
    }, changes, token)
    if not note or not note.get("summary") or not note.get("image_prompt"):
        raise ValueError("the note has no summary or picture prompt")
    gist = {**pr_context({**note, **fields, "pr_number": pr["number"], "title": pr["title"], "author": author,
                          "url": pr["html_url"], **app}), "links": links_for(app)}
    text = call_pollinations_api(
        load_prompt(f"posts/{POST['tone']}/tone"), fill(prompt_text(POST["text"]), gist=json.dumps(gist, indent=2)),
        token, temperature=POST["temperature"],
    )
    if not text:
        raise ValueError("the reply has no text")
    picture, _ = generate_image(note["image_prompt"], token, 1344, 768)  # 16:9, full card width
    if not picture:
        raise ValueError("the picture failed")
    post = message(pr, text, app, fields)
    return lambda: send_discord(webhook, [post], picture)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--production", type=Path, required=True, help="checkout of production for deployment rules")
    parser.add_argument("--preview", action="store_true", help="show held PR readiness; never write or send")
    args = parser.parse_args()
    cutover = github(f"pulls/{CUTOVER_PR}")
    if not cutover["merged_at"]:
        sys.exit(f"#{CUTOVER_PR} is not merged yet: PRs are still posted when they merge")
    content, sha = read_news(HELD_PATH)
    state = json.loads(content) if content else {"held": {}}
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=args.production, text=True).strip()
    discover(state, "production", "main", head, cutover["merge_commit_sha"], cutover,
             lambda files: required_targets(files, args.production))
    master = github("branches/master")["commit"]["sha"]
    # Master's scan starts at its last commit before the cutover; later merges were never posted.
    start = state.get("master") or github("commits", sha="master", until=cutover["merged_at"], per_page=1)[0]["sha"]
    discover(state, "master", "master", master, start, cutover, legacy_targets)
    waiting = waiting_for(state["held"])
    for number, targets in waiting.items():
        print(f"  #{number}: waiting for {', '.join(targets) if targets else 'nothing; ready'}")
    if args.preview:
        return
    for number, targets in waiting.items():
        state["held"][number]["required"] = targets  # never forget a successful deployment while another is held
    sha = save_state(state, sha)  # persist the cursor AND every pending PR before any send
    token, webhook = get_env("POLLINATIONS_TOKEN"), get_env("DISCORD_REALTIME_WEBHOOK_URL")
    problems = []
    for number, targets in waiting.items():
        if targets:
            continue
        try:
            pr = github(f"pulls/{number}")
            folder = f"{PRS_DIR}/{pr['merged_at'][:7]}"
            outcome = deliver(folder, f"pr-{number}", lambda pr=pr: prepare_post(pr, token, webhook))
        except Exception as error:  # noqa: BLE001 - one bad PR must not block the rest
            # A GitHub read, Dev-project lookup, note, model call or picture can
            # raise instead of returning a prepared send. Keep that PR held and
            # try the others, then fail the run with every problem listed.
            print(f"  #{number}: {type(error).__name__}: {error}")
            problems.append(f"#{number} ({type(error).__name__})")
            continue
        print(f"  #{number}: {outcome}")
        if outcome in ("done", "already done"):
            del state["held"][number]
        else:
            problems.append(f"#{number} ({outcome})")
        time.sleep(2)
    save_state(state, sha)
    if problems:
        sys.exit(f"Not posted: {', '.join(problems)}. Failed posts stay held for the next run. "
                 "For a stuck post, check Discord, then run `deliver.py mark prs MONTH PR done|failed`.")


if __name__ == "__main__":
    main()
