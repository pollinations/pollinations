"""Weaver's organizer: asks hosted Weaver to classify an issue or PR and writes the answer to the Dev project.

system-prompt.md is the one definition of areas and priorities.
"""

import sys
import os
import json
import re
import requests
import time
from datetime import date, timedelta
from pathlib import Path
from functools import cache
from typing import Optional


GITHUB_TOKEN = os.getenv("GITHUB_TOKEN")
POLLINATIONS_TOKEN = os.getenv("POLLINATIONS_TOKEN")
try:
    if payload := os.getenv("GITHUB_EVENT"):
        GITHUB_EVENT = json.loads(payload)
    elif event_path := os.getenv("WEAVER_EVENT_PATH"):
        with open(event_path) as event_file:
            GITHUB_EVENT = json.load(event_file)
    else:
        GITHUB_EVENT = {}
except json.JSONDecodeError:
    GITHUB_EVENT = {}
REPO_OWNER = "pollinations"
REPO_NAME = "pollinations"
IS_PULL_REQUEST = "pull_request" in GITHUB_EVENT
ITEM_DATA = (
    GITHUB_EVENT.get("pull_request")
    if IS_PULL_REQUEST
    else GITHUB_EVENT.get("issue", {})
)

ISSUE_NUMBER = ITEM_DATA.get("number")
ISSUE_TITLE = ITEM_DATA.get("title", "")
ISSUE_BODY = ITEM_DATA.get("body", "") or ""
ISSUE_AUTHOR = ITEM_DATA.get("user", {}).get("login", "")
ISSUE_AUTHOR_ID = ITEM_DATA.get("user", {}).get("id")
ISSUE_NODE_ID = ITEM_DATA.get("node_id", "")
GITHUB_API = "https://api.github.com"
GITHUB_GRAPHQL = "https://api.github.com/graphql"
POLLINATIONS_API = "https://gen.pollinations.ai/v1/chat/completions"
WEAVER_MODEL = "community/pollinations-ai/weaver"
PAID_CUSTOMERS_URL = "https://api.europe-west2.gcp.tinybird.co/v0/pipes/paid_customers.json"
# Log what would change instead of writing to GitHub (used by the manual dispatch).
DRY_RUN = os.getenv("DRY_RUN") == "1"

GITHUB_HEADERS = {
    "Authorization": f"Bearer {GITHUB_TOKEN}",
    "Accept": "application/vnd.github+json",
    "Content-Type": "application/json",
}

WEAVER_DIR = Path(__file__).resolve().parent
DEV_PROJECT_ID = "PVT_kwDOBS76fs4AwCAM"
TEAM_IDS = {5099901, 36901823, 74301576, 158852059, 34513273}
# The Discord relay ends each relayed issue with "**Author:** `name` (UID: `123`)".
RELAY_AUTHOR_LINE = re.compile(r"^\*\*Author:\*\* .*\(UID:\s*`?\d+`?\)\s*$", re.MULTILINE)
PRIORITIES = ["Urgent", "High", "Medium", "Low"]
SOURCES = ["Team", "Community", "Agent", "Apps", "Quests"]
# Workflow sources, in order: an issue with the label, or a PR that closes one.
LABEL_SOURCES = [("Apps", "APP-SUBMISSION"), ("Quests", "QUEST")]
# Census responses and community polls are not work: no Area, priority or reward.
NOT_WORK_LABELS = {"BEE-CENSUS", "HONEY-CENSUS", "VOTING"}
APP_SUBMISSION_AREA = "App catalog & showcase"
# Same date as REWARDS_START in enter.pollinations.ai/src/services/quests/groups/github-contributions.ts.
REWARDS_START = "2026-11-05T00:00:00Z"
# From REWARD_FIELD_START in the same file, Enter pays the Dev board's Reward.
REWARD_FIELD_START = "2026-12-21T00:00:00Z"
# Issues whose author Enter does not pay: ISSUE_REPORT_EXCLUDED_LABELS and
# ISSUE_REPORT_EXCLUDED_TITLE in the same file, plus census responses and polls.
UNPAID_ISSUE_LABELS = {"DRAFT-QUEST", "APP-SUBMISSION", "AUTOMATED"} | NOT_WORK_LABELS
UNPAID_ISSUE_TITLE = re.compile(r"\[(?:App|Project) Submission\]|^\[Community(?: Model)? Publisher Access\]", re.I)
# Weaver's reward tier in US dollars. The team can change the amount on the board.
TIER_REWARDS = {
    "pull request": {"none": 0, "trivial": 0.5, "small": 3, "real": 5, "major": 10},
    "issue": {"none": 0, "trivial": 0.5, "small": 1, "real": 3, "major": 5},
}


def log_debug(msg: str):
    print(f"[DEBUG] {msg}", file=sys.stderr)


def log_error(msg: str):
    print(f"[ERROR] {msg}", file=sys.stderr)


def fail(msg: str):
    """Log and exit non-zero so a broken run shows up red in Actions."""
    log_error(msg)
    sys.exit(1)


def area_names() -> list:
    """The areas: the headings of the prompt's Areas section."""
    prompt = (WEAVER_DIR / "system-prompt.md").read_text()
    section = prompt.split("\n## Areas\n", 1)[1].split("\n## ", 1)[0]
    return re.findall(r"^### (.+)$", section, re.MULTILINE)


def bad_request_diagnostics(response: requests.Response) -> str:
    """Log only known error codes and UUID request IDs, never arbitrary response text."""
    fields = []
    try:
        body = response.json()
        error = body.get("error") if isinstance(body, dict) else None
        code = error.get("code") if isinstance(error, dict) else None
        if code in (
            "BAD_REQUEST", "content_blocked", "content_policy_violation",
            "failed_to_download_image", "invalid_image_url", "image_too_large",
            "unsupported_image_media_type", "output_token_limit_exceeded",
            "unsupported_parameter", "invalid_request_error",
        ):
            fields.append(code)
    except ValueError:
        pass
    request_id = response.headers.get("x-request-id", "")
    if re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", request_id):
        fields.append(f"request_id={request_id}")
    return f" ({', '.join(fields)})" if fields else ""


def ask_ai(user_prompt: str) -> Optional[dict]:
    """Return Weaver's object, or None when inference is temporarily unavailable.

    Weaver keeps its prompt server-side and rejects JSON mode, so only the item facts are sent.
    """
    payload = {
        "model": WEAVER_MODEL,
        "messages": [{"role": "user", "content": user_prompt}],
        "reasoning_effort": "low",
        "max_tokens": 2000,
    }
    invalid_output = False
    for attempt in range(3):
        try:
            response = requests.post(
                POLLINATIONS_API, headers={"Authorization": f"Bearer {POLLINATIONS_TOKEN}"},
                json=payload, timeout=120,
            )
        except requests.RequestException:
            log_error("AI transport failed")
        else:
            status = response.status_code
            if 400 <= status < 500 and status != 429:
                details = bad_request_diagnostics(response) if status == 400 else ""
                raise SystemExit(f"AI rejected request: HTTP {status}{details}")
            if status == 200:
                try:
                    data = response.json()
                    content = data["choices"][0]["message"]["content"].strip()
                    # Gen writes each tool call into the answer as an escaped <details> block.
                    content = re.sub(r'<details type="tool_calls".*?</details>', "", content, flags=re.DOTALL).strip()
                    if (fence := re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", content, re.DOTALL)):
                        content = fence.group(1)
                    parsed = json.loads(content)
                    if not isinstance(parsed, dict):
                        raise ValueError("expected one object")
                    return parsed
                except (ValueError, AttributeError, KeyError, IndexError, TypeError):
                    invalid_output = True
                    log_error("AI returned invalid JSON output")
            else:
                log_error(f"AI HTTP {status}")
        if attempt < 2:
            time.sleep(2**attempt)
    if invalid_output:
        raise SystemExit("Weaver returned invalid output and retries were exhausted")
    return None


def graphql_request(query: str, variables: dict = None) -> dict:
    try:
        r = requests.post(
            GITHUB_GRAPHQL,
            headers=GITHUB_HEADERS,
            json={"query": query, "variables": variables or {}},
            timeout=30,
        )
        if r.status_code != 200:
            log_error(f"GraphQL HTTP {r.status_code}: {r.text[:500]}")
            return {}
        data = r.json()
        if "errors" in data:
            log_error(f"GraphQL errors: {data['errors']}")
            return {}
        return data.get("data", {})
    except requests.RequestException as e:
        log_error(f"GraphQL request failed: {e}")
        return {}


def dev_fields(areas: list) -> dict:
    """Dev project fields by name, each {id, options: {name: id}}; fails when one doesn't match."""
    query = """
    query($projectId: ID!) {
        node(id: $projectId) {
            ... on ProjectV2 {
                fields(first: 50) {
                    nodes {
                        ... on ProjectV2SingleSelectField { id name options { id name } }
                        ... on ProjectV2Field { id name dataType }
                    }
                }
            }
        }
    }
    """
    nodes = graphql_request(query, {"projectId": DEV_PROJECT_ID}).get("node", {}).get("fields", {}).get("nodes", [])
    fields = {
        n["name"]: {"id": n["id"], "options": {o["name"]: o["id"] for o in n["options"]}}
        for n in nodes
        if n.get("options")
    }
    reward = [n for n in nodes if n.get("name") == "Reward" and n.get("dataType") == "NUMBER"]
    if not reward:
        fail("Dev field Reward is missing; add it as a Number field")
    fields["Reward"] = {"id": reward[0]["id"]}
    expected = [("Area", areas), ("Priority", PRIORITIES), ("Source", SOURCES)]
    for name, values in expected:
        missing = [v for v in values if v not in fields.get(name, {}).get("options", {})]
        if missing:
            fail(f"Dev field {name} does not match the classification policy; missing options: {missing}")
    return fields


def is_relayed() -> bool:
    """An issue a bot opened on behalf of a person from Discord."""
    return not IS_PULL_REQUEST and bool(RELAY_AUTHOR_LINE.search(ISSUE_BODY))


def author_source() -> str:
    """Team for our accounts, Agent for bot accounts, Community for everyone else."""
    if ISSUE_AUTHOR_ID in TEAM_IDS:
        return "Team"
    if ITEM_DATA.get("user", {}).get("type") == "Bot" and not is_relayed():
        return "Agent"
    return "Community"


@cache
def closing_issues() -> list:
    """Linked issues provide Source labels and context."""
    data = graphql_request(
        """query($id: ID!) { node(id: $id) { ... on PullRequest { closingIssuesReferences(first: 30) { nodes {
            number title state labels(first: 20) { nodes { name } }
        } } } } }""",
        {"id": ISSUE_NODE_ID},
    )
    node = data.get("node")
    if node is None:
        fail(f"Failed to fetch linked issues for PR #{ISSUE_NUMBER}")
    return node["closingIssuesReferences"]["nodes"]


DISCUSSION_FIELDS = """labels(first: 20) { nodes { name } }
    reactions(content: THUMBS_UP) { totalCount }
    comments(last: 10) { nodes { author { login __typename } body } }"""


def discussion() -> dict:
    """What happened after the opening post: labels, +1s, recent human comments and, for issues, the PRs that fix them."""
    data = graphql_request(
        f"""query($id: ID!) {{ node(id: $id) {{
            ... on Issue {{ {DISCUSSION_FIELDS}
                closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {{ nodes {{ number title state }} }} }}
            ... on PullRequest {{ {DISCUSSION_FIELDS} }} }} }}""",
        {"id": ISSUE_NODE_ID},
    )
    node = data.get("node")
    if node is None:
        fail(f"Failed to fetch the discussion of #{ISSUE_NUMBER}")
    # Bots (including this organizer's reward comment) add no evidence.
    comments = [{"author": c["author"]["login"], "text": c["body"][:600]} for c in node["comments"]["nodes"]
                if c.get("author") and c["author"]["__typename"] != "Bot" and not c["author"]["login"].endswith("[bot]")]
    fixes = (node.get("closedByPullRequestsReferences") or {}).get("nodes", [])
    return {"labels": [label["name"] for label in node["labels"]["nodes"]],
            "thumbs_up": node["reactions"]["totalCount"],
            "linked": [{"number": f["number"], "title": f["title"], "state": f["state"]} for f in fixes],
            "comments": comments}


def item_source(labels: set) -> str:
    """Exactly one source: Apps, then Quests, then who opened it."""
    linked = {
        label["name"].upper()
        for issue in closing_issues()
        for label in issue["labels"]["nodes"]
    } if IS_PULL_REQUEST else set()
    for name, label in LABEL_SOURCES:
        if label in labels or label in linked:
            return name
    return author_source()


@cache
def paying_customers() -> Optional[set]:
    """GitHub IDs of people who have bought credits, or None when the list can't be read."""
    token = os.getenv("TINYBIRD_READ_TOKEN")
    if not token:
        return None
    try:
        r = requests.get(PAID_CUSTOMERS_URL, headers={"Authorization": f"Bearer {token}"}, timeout=30)
        r.raise_for_status()
        return {row["github_id"] for row in r.json().get("data", []) if row.get("github_id") is not None}
    except (requests.RequestException, ValueError, KeyError):
        return None


# A held PR's title starts with its planned merge date: "🕒 2026-12-28 | fix: ...".
DATED_TITLE = re.compile(r"^🕒 (\d{4}-\d{2}-\d{2}) \|")


def deadline_near() -> bool:
    """A dated draft PR within a week of its date, or past it. The daily run rechecks these."""
    match = DATED_TITLE.match(ISSUE_TITLE)
    if not (IS_PULL_REQUEST and ITEM_DATA.get("draft") and match):
        return False
    return date.fromisoformat(match.group(1)) <= date.today() + timedelta(days=7)


def with_customer_boost(priority: Optional[str], source: str) -> Optional[str]:
    """At least High for a dated draft near its date, and for a paying customer's community item.
    The customer reason is never published."""
    if priority not in ("Medium", "Low"):
        return priority
    if deadline_near():
        return "High"
    if source != "Community":
        return priority
    customers = paying_customers()
    if customers is None:
        print("::warning::Paying-customer list unavailable; priorities were not raised for customers.")
        return priority
    return "High" if ISSUE_AUTHOR_ID in customers else priority

def add_to_dev() -> str:
    if DRY_RUN:
        return "dry-run"
    mutation = """
    mutation($projectId: ID!, $contentId: ID!) {
        addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
    }
    """
    data = graphql_request(mutation, {"projectId": DEV_PROJECT_ID, "contentId": ISSUE_NODE_ID})
    item_id = data.get("addProjectV2ItemById", {}).get("item", {}).get("id")
    if not item_id:
        fail(f"Failed to add #{ISSUE_NUMBER} to the Dev project")
    return item_id


def set_field(item_id: str, field: dict, value: Optional[str]):
    """Set a single-select field, or clear it when value is None."""
    if DRY_RUN:
        return
    if value is None:
        mutation = """
        mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!) {
            clearProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId }) {
                projectV2Item { id }
            }
        }
        """
        variables = {}
    else:
        mutation = """
        mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
            updateProjectV2ItemFieldValue(input: {
                projectId: $projectId, itemId: $itemId, fieldId: $fieldId,
                value: { singleSelectOptionId: $optionId }
            }) { projectV2Item { id } }
        }
        """
        variables = {"optionId": field["options"][value]}
    data = graphql_request(mutation, {"projectId": DEV_PROJECT_ID, "itemId": item_id, "fieldId": field["id"], **variables})
    if not data:
        fail(f"Failed to set field {field['id']} to {value!r} on #{ISSUE_NUMBER}")


def reward_on_board(item_id: str, field: dict, tier: str) -> Optional[float]:
    """Sets an empty Reward from Weaver's tier and returns the amount on the board.

    Reads the item live, since a rerun replays the opening event: a closed item or a
    quest issue gets none, and a value the team set, 0 included, is kept.
    """
    if DRY_RUN:
        return TIER_REWARDS[item_kind()][tier]
    query = """
    query($itemId: ID!) {
        node(id: $itemId) {
            ... on ProjectV2Item {
                fieldValueByName(name: "Reward") { ... on ProjectV2ItemFieldNumberValue { number } }
                content {
                    ... on PullRequest { closed }
                    ... on Issue { closed labels(first: 50) { nodes { name } } }
                }
            }
        }
    }
    """
    node = graphql_request(query, {"itemId": item_id}).get("node") or {}
    content = node.get("content") or {}
    # A partial answer must not look like an empty Reward or an open item.
    if "fieldValueByName" not in node or "closed" not in content or (not IS_PULL_REQUEST and "labels" not in content):
        fail(f"Failed to read Reward on #{ISSUE_NUMBER}")
    labels = {label["name"].upper() for label in content.get("labels", {}).get("nodes", [])}
    if content["closed"] or labels & (UNPAID_ISSUE_LABELS | {"QUEST"}):
        return None
    # Only an explicit null is an empty Reward.
    if node["fieldValueByName"] is not None:
        if node["fieldValueByName"].get("number") is None:
            fail(f"Unreadable Reward on #{ISSUE_NUMBER}")
        return node["fieldValueByName"]["number"]
    amount = TIER_REWARDS[item_kind()][tier]
    mutation = """
    mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $amount: Float!) {
        updateProjectV2ItemFieldValue(input: {
            projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { number: $amount }
        }) { projectV2Item { id } }
    }
    """
    if not graphql_request(mutation, {"projectId": DEV_PROJECT_ID, "itemId": item_id, "fieldId": field["id"], "amount": amount}):
        fail(f"Failed to set Reward on #{ISSUE_NUMBER}")
    return amount


def item_kind() -> str:
    return "pull request" if IS_PULL_REQUEST else "issue"


def fetch_pr_files() -> list:
    files = []
    page = 1
    while True:
        try:
            r = requests.get(
                f"{GITHUB_API}/repos/{REPO_OWNER}/{REPO_NAME}/pulls/{ISSUE_NUMBER}/files",
                headers=GITHUB_HEADERS,
                params={"per_page": 100, "page": page},
                timeout=15,
            )
        except requests.RequestException as e:
            fail(f"Exception fetching files for PR #{ISSUE_NUMBER}: {e}")
        if r.status_code != 200:
            fail(f"Failed to fetch files for PR #{ISSUE_NUMBER}: {r.status_code} - {r.text[:200]}")
        batch = [f["filename"] for f in r.json()]
        files.extend(batch)
        if len(batch) < 100:
            return files
        page += 1


def item_prompt(kind, author, author_type, title, body, files, linked, context=None, opened=""):
    facts = ""
    if kind == "pull request":
        facts = f"Changed files ({len(files)}):\n" + "\n".join(files[:300])
        if len(files) > 300:
            facts += f"\n... and {len(files) - 300} more"
        facts += "\nLinked issues (hints, verify against PR scope):\n" + json.dumps(linked, ensure_ascii=False)
    if context:
        facts += f"\nLabels: {', '.join(context['labels']) or 'none'}\n+1 reactions: {context['thumbs_up']}"
        if context["linked"]:
            facts += "\nPRs linked to fix it:\n" + json.dumps(context["linked"], ensure_ascii=False)
        if context["comments"]:
            facts += "\nRecent comments, oldest first:\n" + json.dumps(context["comments"], ensure_ascii=False)
    item = "a pull request" if kind == "pull request" else "an issue"
    return f"This is {item}.\nOpened: {opened[:10]}\nAuthor: {author} ({author_type})\nTitle: {title}\nBody: {body[:6000]}\n{facts}\n"


def classify(areas: list) -> Optional[dict]:
    linked = [{"number": i["number"], "title": i.get("title"), "state": i.get("state")}
              for i in closing_issues()] if IS_PULL_REQUEST else []
    prompt = item_prompt(item_kind(), ISSUE_AUTHOR,
                         "a person, relayed from Discord" if is_relayed() else ITEM_DATA.get("user", {}).get("type", "User"),
                         ISSUE_TITLE, ISSUE_BODY, fetch_pr_files() if IS_PULL_REQUEST else [], linked,
                         discussion(), ITEM_DATA.get("created_at", ""))
    raw = ask_ai(prompt)
    if raw is None:
        return None
    try:
        return classification_answer(raw, areas)
    except ValueError as error:
        fail(f"Invalid classification for #{ISSUE_NUMBER}: {error}")


def classification_answer(raw: dict, areas: list) -> dict:
    # An answer missing a field must not clear the board's Area or Priority.
    if set(raw) != {"area", "priority", "tier", "reasoning"}:
        raise ValueError("expected precisely the four Weaver response fields")
    if raw["tier"] not in TIER_REWARDS["issue"]:
        raise ValueError(f"invalid tier: {raw['tier']!r}")
    if not isinstance(raw["reasoning"], str) or not raw["reasoning"].strip():
        raise ValueError("missing reasoning")
    if raw["area"] is None and raw["priority"] is not None:
        raise ValueError("an unclassified item must have null fields")
    area = raw["area"]
    if area is not None and area not in areas:
        raise ValueError(f"invalid area: {area!r}")
    # Promotions have no priority.
    if area is None:
        return {"area": None, "priority": None, "tier": "none"}
    if raw.get("priority") not in PRIORITIES:
        raise ValueError(f"invalid priority: {raw.get('priority')!r}")
    return {"area": area, "priority": raw["priority"], "tier": raw["tier"]}


def earns_reward():
    """Whether Enter pays this item's author for it."""
    labels = {label["name"].upper() for label in ITEM_DATA.get("labels", [])}
    excluded_issue = labels & UNPAID_ISSUE_LABELS or UNPAID_ISSUE_TITLE.search(ISSUE_TITLE)
    return ITEM_DATA.get("user", {}).get("type") != "Bot" and (IS_PULL_REQUEST or not excluded_issue)


def reward_eligible():
    return (GITHUB_EVENT.get("action") == "opened" and ITEM_DATA.get("created_at", "") >= REWARDS_START
            and earns_reward())


def write_reward_comment(amount: Optional[float] = None):
    """Announce the reward: the board's amount when given, else the fixed one. Enter pays it without reading this comment."""
    if not reward_eligible() or (amount is not None and not 0 < amount <= 10_000):
        return
    if amount is not None:
        reward = f"{amount:.2f}".removesuffix(".00")
        claim = "once it is merged into main" if IS_PULL_REQUEST else "once a merged PR closes this issue, also when they wrote the fix"
        rule = (f"The {'PR' if IS_PULL_REQUEST else 'issue'} author can claim this {claim}. "
                "The team can change the amount on the Dev board until the reward is recorded.")
        if IS_PULL_REQUEST:
            rule += " A community quest it closes pays its bounty instead when that is higher."
    elif IS_PULL_REQUEST:
        reward, rule = 5, "The PR author can claim this once it is merged into main. A `reward-N` label on this PR, or else on the community quest it closes, sets the amount instead."
    else:
        reward, rule = 2, "The issue author can claim this once a merged PR closes this issue, also when they wrote the fix."
    body = f"Earns 🌱 ${reward} in Quest balance\n\n{rule} Claim at https://enter.pollinations.ai/quests."
    try:
        r = requests.post(f"{GITHUB_API}/repos/{REPO_OWNER}/{REPO_NAME}/issues/{ISSUE_NUMBER}/comments",
                          headers=GITHUB_HEADERS, json={"body": body}, timeout=10)
    except requests.RequestException as e:
        fail(f"Exception posting the reward comment on #{ISSUE_NUMBER}: {e}")
    if r.status_code != 201:
        fail(f"Failed to post the reward comment on #{ISSUE_NUMBER}: {r.status_code} - {r.text[:200]}")


def report_skipped_classification(reason):
    message = f"{reason} for #{ISSUE_NUMBER}. Skipped project writes."
    if reward_eligible():
        message += " Missed opening reward announcement. Rerun the original opening event to recover it."
    print(f"::warning::{message}")
    if summary := os.getenv("GITHUB_STEP_SUMMARY"):
        run_url = f"{os.getenv('GITHUB_SERVER_URL')}/{os.getenv('GITHUB_REPOSITORY')}/actions/runs/{os.getenv('GITHUB_RUN_ID')}"
        with open(summary, "a") as stream:
            print(f"{message} [Original run]({run_url})", file=stream)


def main():
    if not GITHUB_TOKEN or not POLLINATIONS_TOKEN:
        fail("GITHUB_TOKEN and POLLINATIONS_TOKEN are required")
    if not ISSUE_NUMBER or not ISSUE_NODE_ID:
        log_debug("Missing issue or PR number, skipping")
        return
    labels ={l.get("name", "").upper() for l in ITEM_DATA.get("labels", []) if isinstance(l, dict)}
    if not IS_PULL_REQUEST and labels & NOT_WORK_LABELS:
        log_debug(f"#{ISSUE_NUMBER} is a census response or poll; skipping")
        return

    areas = area_names()
    fields = dev_fields(areas)

    # A workflow label added after opening only changes the Source.
    if GITHUB_EVENT.get("action") == "labeled":
        source = item_source(labels)
        print(f"{'DRY-RUN ' if DRY_RUN else ''}#{ISSUE_NUMBER}\t{source}\t(label added)\t{ISSUE_TITLE}")
        set_field(add_to_dev(), fields["Source"], source)
        return

    if not IS_PULL_REQUEST and "APP-SUBMISSION" in labels:
        answer = {"area": APP_SUBMISSION_AREA, "priority": "Low"}
    else:
        try:
            answer = classify(areas)
        except SystemExit:
            report_skipped_classification("Classification failed")
            raise
        if answer is None:
            report_skipped_classification("Classifier unavailable")
            return
        if not IS_PULL_REQUEST and answer["area"] is None:
            log_debug(f"#{ISSUE_NUMBER} is not work; skipping")
            return

    source = item_source(labels)
    # Weaver owns priority: each classification replaces the previous value.
    priority = with_customer_boost(answer["priority"], source)
    print(f"{'DRY-RUN ' if DRY_RUN else ''}#{ISSUE_NUMBER}\t{source}\t{answer['area']}\t{priority}\t{ISSUE_TITLE}")

    item_id = add_to_dev()
    set_field(item_id, fields["Area"], answer["area"])
    set_field(item_id, fields["Source"], source)
    set_field(item_id, fields["Priority"], priority)

    # App listings have their own reward; access requests earn none. Same rules as
    # ISSUE_REPORT_EXCLUDED_TITLE in enter.pollinations.ai/src/services/quests/groups/github-contributions.ts.
    # A quest issue's reporter keeps the fixed reward; its bounty goes to whoever completes it.
    # Promotions (no Area) and app submissions (no tier) get no Reward.
    reward = reward_on_board(item_id, fields["Reward"], answer["tier"]) if answer.get("tier") and answer["area"] and earns_reward() else None
    if ITEM_DATA.get("created_at", "") < REWARD_FIELD_START or (not IS_PULL_REQUEST and "QUEST" in labels):
        write_reward_comment()
    elif reward is not None:
        write_reward_comment(reward)


if __name__ == "__main__":
    main()
