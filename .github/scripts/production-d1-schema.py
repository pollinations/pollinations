"""Decide whether this production deployment needs to run D1 migrations."""

import hashlib
import json
import os
import subprocess
import tomllib
from pathlib import Path

WORKFLOW = ".github/workflows/deploy-cloudflare-production.yml"
ENTER = Path("enter.pollinations.ai")


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def api(path):
    result = subprocess.run(
        ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"],
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    )
    return json.loads(result.stdout)


def migration_target():
    config = tomllib.loads((ENTER / "wrangler.toml").read_text())
    (database,) = (
        db
        for db in config["env"]["production"]["d1_databases"]
        if db["binding"] == "DB"
    )
    command = json.loads((ENTER / "package.json").read_text())["scripts"][
        "migrate:production"
    ]
    identity = [os.environ["CLOUDFLARE_ACCOUNT_ID"], database, command]
    target = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    directory = ENTER / database["migrations_dir"]
    # Custom Wrangler patterns may select nested files. Keep the conservative
    # whole-directory fingerprint for those configurations.
    if "migrations_pattern" in database:
        tree = git("rev-parse", f"HEAD:{directory}")
    else:
        entries = subprocess.check_output(["git", "ls-tree", "-z", f"HEAD:{directory}"])
        sql = []
        for entry in entries.split(b"\0"):
            header, _, name = entry.partition(b"\t")
            if (
                header.startswith((b"100644 ", b"100755 "))
                and name.endswith(b".sql")
                and not name.startswith(b".")
            ):
                sql.append(entry)
        tree = hashlib.sha256(b"\0".join(sql)).hexdigest()
    return target, directory, tree


def proven(record, target, tree, read):
    if (
        not record
        or record["payload"].get("target") != target
        or record["payload"].get("tree") != tree
    ):
        return False
    # The receipt is uploaded by Actions only after Wrangler succeeds. Its
    # immutable run association and unique deployment ID prevent replay.
    receipt = f"production-d1-{record['id']}"
    artifacts = read(f"actions/artifacts?name={receipt}&per_page=1")["artifacts"]
    if not artifacts or artifacts[0]["expired"]:
        return False
    source = artifacts[0]["workflow_run"]
    if source["head_branch"] != "production" or source["head_sha"] != record["sha"]:
        return False
    run = read(f"actions/runs/{source['id']}")
    return (
        run["path"] == WORKFLOW
        and run["event"] in ("push", "workflow_dispatch")
        and run["id"] == record["payload"]["run_id"]
    )


def check_schema(read):
    if os.environ["GITHUB_REF"] != "refs/heads/production":
        raise SystemExit(
            "The production migration gate requires the production branch."
        )

    target, directory, tree = migration_target()
    # Separate task from ordinary environment deployments. Look only at the
    # newest attempt, including attempts interrupted after a partial migration.
    attempts = read("deployments?environment=production&task=d1-migration&per_page=1")
    record = attempts[0] if attempts else None
    if record and (
        record["creator"]["login"] != "github-actions[bot]"
        or not isinstance(record["payload"], dict)
    ):
        record = None
    if proven(record, target, tree, read):
        print(
            f"Production migration tree {tree} already applied by deployment {record['id']}."
        )
        return {"applied_id": record["id"]}

    if (
        record
        and record["payload"].get("target") == target
        and record["payload"].get("tree") != tree
    ):
        # Wrangler records filenames. Reapplying an older or edited SQL file
        # can report success without restoring the previous database schema.
        changed = git(
            "diff",
            "--no-renames",
            "--name-only",
            "--diff-filter=DMT",
            record["sha"],
            "HEAD",
            "--",
            f":(glob){directory}/*.sql",
        )
        if changed:
            raise SystemExit(
                f"Use a new forward migration for previously attempted SQL files:\n{changed}"
            )

    return {"migrate": "true", "target": target, "tree": tree}


if __name__ == "__main__":
    outputs = check_schema(api)
    outputs["checked_attempt"] = os.environ["GITHUB_RUN_ATTEMPT"]
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        for name, value in outputs.items():
            print(f"{name}={value}", file=out)
