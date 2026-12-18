import os
import runpy
import shutil
import unittest
from contextlib import chdir
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

gate = runpy.run_path(str(Path(__file__).with_name("production-d1-schema.py")))
proven = gate["proven"]


class MigrationReceiptTest(unittest.TestCase):
    def setUp(self):
        self.record = {
            "id": 25,
            "sha": "commit",
            "payload": {"tree": "schema", "target": "database", "run_id": 41},
        }
        self.artifact = {
            "expired": False,
            "workflow_run": {
                "id": 41,
                "head_branch": "production",
                "head_sha": "commit",
            },
        }
        self.run = {"id": 41, "path": gate["WORKFLOW"], "event": "workflow_dispatch"}
        self.responses = {
            "actions/artifacts?name=production-d1-25&per_page=1": {
                "artifacts": [self.artifact]
            },
            "actions/runs/41": self.run,
        }

    def check(self, record, target="database", tree="schema"):
        return proven(record, target, tree, self.responses.__getitem__)

    def test_exact_target_and_tree_from_production(self):
        self.assertTrue(self.check(self.record))
        self.assertFalse(self.check(self.record, tree="new migration"))
        self.assertFalse(self.check(self.record, target="different database"))
        self.assertFalse(self.check(None))

    def test_new_attempt_without_receipt_supersedes_success(self):
        self.responses["actions/artifacts?name=production-d1-26&per_page=1"] = {
            "artifacts": []
        }
        self.assertFalse(self.check({**self.record, "id": 26}))
        self.artifact["expired"] = True
        self.assertFalse(self.check(self.record))

    @patch.dict(
        os.environ,
        GITHUB_REF="refs/heads/production",
        CLOUDFLARE_ACCOUNT_ID="local-test",
    )
    def test_workflow_decision_on_the_checked_out_migrations(self):
        check = gate["check_schema"]
        attempts = []
        self.responses[
            "deployments?environment=production&task=d1-migration&per_page=1"
        ] = attempts
        read = self.responses.__getitem__
        initial = check(read)
        self.assertEqual(initial["migrate"], "true")
        self.record["payload"].update(target=initial["target"], tree=initial["tree"])
        self.record["creator"] = {"login": "github-actions[bot]"}
        self.record["sha"] = self.artifact["workflow_run"]["head_sha"] = gate["git"](
            "rev-parse", "HEAD"
        )
        attempts.append(self.record)
        self.assertEqual(check(read), {"applied_id": 25})

        # A newer failed/interrupted attempt supersedes the older receipt.
        attempts.insert(0, {**self.record, "id": 26})
        self.responses["actions/artifacts?name=production-d1-26&per_page=1"] = {
            "artifacts": []
        }
        self.assertEqual(check(read), initial)
        with (
            patch.dict(os.environ, GITHUB_REF="refs/heads/main"),
            self.assertRaises(SystemExit),
        ):
            check(read)

    @patch.dict(
        os.environ,
        GITHUB_REF="refs/heads/production",
        CLOUDFLARE_ACCOUNT_ID="local-test",
    )
    def test_edited_or_removed_migration_after_an_attempt_requires_forward_sql(self):
        enter = gate["ENTER"]
        git = gate["git"]
        with TemporaryDirectory() as repo:
            (Path(repo) / enter).mkdir()
            for name in ("package.json", "wrangler.toml"):
                shutil.copy(enter / name, Path(repo) / enter / name)
            with chdir(repo):
                git("init", "--quiet")
                sql = enter / "drizzle" / "001.sql"
                sql.parent.mkdir()
                sql.write_text("SELECT 1;")
                git("add", ".")

                def commit():
                    git(
                        "-c",
                        "user.name=Tests",
                        "-c",
                        "user.email=tests@example.com",
                        "commit",
                        "-qam",
                        "test migration",
                        "--no-gpg-sign",
                    )

                commit()
                target, _, tree = gate["migration_target"]()
                record = {
                    "sha": git("rev-parse", "HEAD"),
                    "creator": {"login": "github-actions[bot]"},
                    "payload": {
                        "target": target,
                        "tree": tree,
                    },
                }
                for nested in ("meta/001.json", "deferred/002.sql"):
                    path = sql.parent / nested
                    path.parent.mkdir()
                    path.write_text("deferred")
                (sql.parent / ".hidden.sql").write_text("SELECT 2;")
                (sql.parent / "link.sql").symlink_to(sql.name)
                git("add", ".")
                commit()
                self.assertEqual(gate["migration_target"]()[2], tree)
                (sql.parent / "002.sql").write_text("SELECT 2;")
                git("add", ".")
                commit()
                added = gate["migration_target"]()[2]
                self.assertNotEqual(added, tree)
                read = {
                    "deployments?environment=production&task=d1-migration&per_page=1": [
                        record
                    ]
                }.__getitem__
                self.assertEqual(gate["check_schema"](read)["migrate"], "true")
                sql.write_text("SELECT 3;")
                commit()
                self.assertNotEqual(gate["migration_target"]()[2], added)
                with self.assertRaisesRegex(SystemExit, "forward migration"):
                    gate["check_schema"](read)
                sql.unlink()
                commit()
                with self.assertRaisesRegex(SystemExit, "forward migration"):
                    gate["check_schema"](read)

    def test_receipt_must_be_from_the_recorded_production_run(self):
        for obj, key, wrong in [
            (self.artifact["workflow_run"], "head_branch", "main"),
            (self.artifact["workflow_run"], "head_sha", "older"),
            (self.run, "path", "another.yml"),
            (self.run, "event", "pull_request_target"),
            (self.record["payload"], "run_id", 40),
        ]:
            with self.subTest(key=key):
                original = obj[key]
                obj[key] = wrong
                self.assertFalse(self.check(self.record))
                obj[key] = original


if __name__ == "__main__":
    unittest.main()
