import importlib.util
import unittest
import json
import os
import subprocess
from contextlib import redirect_stdout
from io import StringIO
import tempfile
from pathlib import Path
from unittest.mock import Mock, call, patch

spec = importlib.util.spec_from_file_location("project_manager", Path(__file__).with_name("project_manager.py"))
manager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manager)
classification_answer = manager.classification_answer


class ClassificationTest(unittest.TestCase):
    def setUp(self):
        # The discussion lookup is GraphQL; its own test covers it.
        patcher = patch.object(manager, "discussion", return_value=None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_quest_label_classifies_issues_and_linked_prs(self):
        with patch.object(manager, "IS_PULL_REQUEST", False):
            self.assertEqual(manager.item_source({"QUEST"}), "Quests")
        linked = [{"labels": {"nodes": [{"name": "QUEST"}]}}]
        with patch.object(manager, "IS_PULL_REQUEST", True), \
             patch.object(manager, "closing_issues", return_value=linked):
            self.assertEqual(manager.item_source(set()), "Quests")

    def test_prs_get_a_priority_on_the_four_level_scale(self):
        for level in ("Urgent", "High", "Medium", "Low"):
            self.assertEqual(classification_answer({"area": "Models · Repair", "priority": level}, ["Models · Repair"], True),
                             {"area": "Models · Repair", "priority": level})
        for invalid in (None, "Express"):
            with self.assertRaises(ValueError):
                classification_answer({"area": "Models · Repair", "priority": invalid}, ["Models · Repair"], True)

    def test_models_areas_come_from_the_policy(self):
        areas = manager.area_names(manager.read_brief())
        self.assertEqual([a for a in areas if a.startswith("Models")],
                         ["Models · Add", "Models · Repair", "Models · Update", "Models · Retire"])
        self.assertNotIn("Models", areas)
        with self.assertRaises(ValueError):
            classification_answer({"area": "Models", "priority": "Low"}, areas, False)

    def test_issues_need_a_priority(self):
        answer = {"area": "Docs & support", "priority": "Low"}
        self.assertEqual(classification_answer(answer, ["Docs & support"], False), answer)
        with self.assertRaises(ValueError):
            classification_answer({**answer, "priority": None}, ["Docs & support"], False)

    def test_unclassified_work_does_not_get_a_priority(self):
        self.assertEqual(classification_answer({"area": None, "priority": "High"}, ["Models"], True),
                         {"area": None, "priority": None})
        with self.assertRaises(ValueError):
            classification_answer({"area": "Unknown"}, ["Models"], True)


    def test_linked_issues_reach_classifier_prompt(self):
        linked = [{"number": 42, "title": "Model fails", "state": "OPEN", "labels": {"nodes": []}}]
        with patch.object(manager, "IS_PULL_REQUEST", True), \
             patch.object(manager, "fetch_pr_files", return_value=["shared/registry/text.ts"]), \
             patch.object(manager, "closing_issues", return_value=linked), \
             patch.object(manager, "ask_ai", return_value={"area": "Models · Repair", "priority": "High"}) as ask:
            answer = manager.classify("brief", ["Models · Repair"])
        self.assertEqual(answer["area"], "Models · Repair")
        prompt = ask.call_args.args[1]
        self.assertIn('"number": 42', prompt)
        self.assertIn('"title": "Model fails"', prompt)
        self.assertIn("shared/registry/text.ts", prompt)
        self.assertIn("hints, verify against PR scope", prompt)

    def test_promotion_pr_gets_no_area_through_main(self):
        fields = {name: {"id": name} for name in ("Area", "Source", "Priority")}
        context = {"IS_PULL_REQUEST": True, "ISSUE_NUMBER": 1, "ISSUE_NODE_ID": "pr-node",
                   "GITHUB_TOKEN": "test", "POLLINATIONS_TOKEN": "test", "GITHUB_EVENT": {},
                   "ITEM_DATA": {"labels": []}, "DRY_RUN": False}
        with patch.multiple(manager, **context), \
             patch.object(manager, "dev_fields", return_value=fields), \
             patch.object(manager, "fetch_pr_files", return_value=[]), \
             patch.object(manager, "closing_issues", return_value=[]), \
             patch.object(manager, "ask_ai", return_value={"area": None, "priority": None}), \
             patch.object(manager, "add_to_dev", return_value="item"), \
             patch.object(manager, "set_field") as write, \
             patch.object(manager.requests, "patch") as native_type:
            manager.main()
        write.assert_any_call("item", fields["Area"], None)
        write.assert_any_call("item", fields["Priority"], None)
        native_type.assert_not_called()

    def test_automation_labels_update_only_source(self):
        for label, source in (("APP-SUBMISSION", "Apps"), ("QUEST", "Quests")):
            with self.subTest(label=label), \
                 patch.multiple(manager, IS_PULL_REQUEST=False, ISSUE_NUMBER=42, ISSUE_NODE_ID="issue",
                                GITHUB_TOKEN="test", POLLINATIONS_TOKEN="test", GITHUB_EVENT={"action": "labeled"},
                                ITEM_DATA={"labels": [{"name": label}]}), \
                 patch.object(manager, "dev_fields", return_value={"Source": {"id": "source"}}), \
                 patch.object(manager, "classify") as classify, \
                 patch.object(manager, "add_to_dev", return_value="item"), patch.object(manager, "set_field") as write:
                manager.main()
            classify.assert_not_called()
            write.assert_called_once_with("item", {"id": "source"}, source)

    def test_unavailable_classifier_skips_without_failing(self):
        context = {"IS_PULL_REQUEST": True, "ISSUE_NUMBER": 3, "ISSUE_NODE_ID": "pr-node",
                   "GITHUB_TOKEN": "test", "POLLINATIONS_TOKEN": "test", "GITHUB_EVENT": {},
                   "ITEM_DATA": {"labels": []}}
        with patch.multiple(manager, **context), \
             patch.object(manager, "dev_fields", return_value={}), \
             patch.object(manager, "fetch_pr_files", return_value=[]), \
             patch.object(manager, "closing_issues", return_value=[]), \
             patch.object(manager, "ask_ai", return_value=None), \
             patch.object(manager, "add_to_dev") as add:
            manager.main()
        add.assert_not_called()

    def test_rejected_ai_request_fails_at_once_but_outage_returns_none(self):
        with patch.object(manager.time, "sleep"):
            with patch.object(manager.requests, "post", return_value=Mock(status_code=503, text="")):
                self.assertIsNone(manager.ask_ai("system", "user"))
            with patch.object(manager.requests, "post", return_value=Mock(status_code=401, text="")) as post:
                with self.assertRaises(SystemExit):
                    manager.ask_ai("system", "user")
        post.assert_called_once()

    def test_missing_linked_issue_node_fails_and_is_not_cached(self):
        manager.closing_issues.cache_clear()
        linked = {"node": {"closingIssuesReferences": {"nodes": []}}}
        with patch.object(manager, "graphql_request", side_effect=[{}, linked]):
            with self.assertRaises(SystemExit):
                manager.closing_issues()
            self.assertEqual(manager.closing_issues(), [])
        manager.closing_issues.cache_clear()


class WeaverTest(unittest.TestCase):
    def setUp(self):
        # The discussion lookup is GraphQL; its own test covers it.
        patcher = patch.object(manager, "discussion", return_value=None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_saved_configuration_matches_markdown_and_rejects_drift(self):
        script = ["bash", str(manager.WEAVER_DIR / "config.sh")]
        config = json.loads(subprocess.check_output(script))
        self.assertEqual(config, json.loads((manager.WEAVER_DIR / "agent.json").read_text()))
        prompt = (manager.WEAVER_DIR / "system-prompt.md").read_text().strip()
        self.assertEqual(config["systemPrompt"], prompt)
        self.assertLessEqual(len(prompt.encode("utf-16-le")) // 2, 8000)
        self.assertEqual((config["baseModel"], config["visibility"], config["mcpServers"]),
                         (manager.CLASSIFIER_MODEL, "private", ["repo"]))
        saved = dict(config, id="id", model="community/pollinations-ai/weaver", type="prompt_agent")
        for change in ({}, {"systemPrompt": prompt + " changed"}, {"visibility": "public"},
                       {"mcpServers": ["pollinations"]}, {"baseModel": "other"}, {"id": "other"}, {"model": "other"}):
            with self.subTest(change=list(change)):
                status = subprocess.run(script + ["verify", "id", saved["model"]], text=True,
                                        input=json.dumps({**saved, **change}), capture_output=True)
                self.assertEqual(status.returncode == 0, not change)

    def test_direct_request_sends_policy_and_hosted_request_sends_only_facts(self):
        response = Mock(status_code=200)
        response.json.return_value = {"choices": [{"message": {"content": '```json\n{"area":null}\n```'}}]}
        with patch.object(manager.requests, "post", return_value=response) as post:
            self.assertEqual(manager.ask_ai("reviewed policy", "item facts", hosted_model="weaver"), {"area": None})
            payload = post.call_args.kwargs["json"]
            self.assertEqual(payload["messages"], [{"role": "user", "content": "item facts"}])
            self.assertEqual(payload["model"], "weaver")
            self.assertNotIn("response_format", payload)
            response.json.return_value["choices"][0]["message"]["content"] = (
                '<details type="tool_calls" done="true" id="c1" name="search_code" arguments="{&quot;query&quot;:&quot;x&quot;}">\n'
                '<summary>Tool Executed</summary>\n{&quot;results&quot;:[]}\n</details>\n\n{"area":null}'
            )
            self.assertEqual(manager.ask_ai("reviewed policy", "item facts", hosted_model="weaver"), {"area": None})
            response.json.return_value["choices"][0]["message"]["content"] = json.dumps({
                "area": "Models · Update", "priority": "Low", "reasoning": "Planned provider switch."
            })
            brief = manager.read_brief()
            with patch.dict(os.environ, clear=True), patch.object(manager, "IS_PULL_REQUEST", False):
                answer = manager.classify(brief, manager.area_names(brief))
            self.assertEqual(answer, {"area": "Models · Update", "priority": "Low"})
            direct = post.call_args.kwargs["json"]
            self.assertEqual(direct["model"], manager.CLASSIFIER_MODEL)
            self.assertEqual(direct["messages"][0], {"role": "system", "content": brief})
            self.assertEqual(direct["response_format"], {"type": "json_object"})

    def test_invalid_hosted_output_and_rejected_key_fail(self):
        with patch.object(manager.time, "sleep"):
            for content in ("Here is {}.", "{} {}", "[]", "```json\n{}\n``` followed by advice"):
                response = Mock(status_code=200)
                response.json.return_value = {"choices": [{"message": {"content": content}}]}
                with patch.object(manager.requests, "post", return_value=response) as post, self.assertRaisesRegex(SystemExit, "invalid output"):
                    manager.ask_ai("", "facts", hosted_model="weaver")
                self.assertEqual(post.call_count, 3)
            with patch.object(manager.requests, "post", return_value=Mock(status_code=403)) as post, self.assertRaisesRegex(SystemExit, "403"):
                manager.ask_ai("", "facts", hosted_model="weaver")
            post.assert_called_once()

    def test_weaver_priority_replaces_the_old_one_and_paying_customers_get_at_least_high(self):
        priority = {"id": "Priority"}
        fields = {"Area": {}, "Priority": priority, "Source": {}}
        cases = (("Low", "Community", 7, "High"), ("Medium", "Community", 7, "High"), ("Urgent", "Community", 7, "Urgent"),
                 ("Low", "Community", 8, "Low"), ("Low", "Team", 7, "Low"))
        for proposed, source, author, expected in cases:
            manager.paying_customers.cache_clear()
            with self.subTest(proposed=proposed, source=source, author=author), \
                 patch.multiple(manager, IS_PULL_REQUEST=False, ISSUE_NUMBER=42, ISSUE_NODE_ID="node", ISSUE_AUTHOR_ID=author,
                                POLLINATIONS_TOKEN="test", GITHUB_TOKEN="test", GITHUB_EVENT={}, ITEM_DATA={}), \
                 patch.dict(os.environ, {"TINYBIRD_READ_TOKEN": "test"}), \
                 patch.object(manager.requests, "get", return_value=Mock(json=Mock(return_value={"data": [{"github_id": 7}]}))), \
                 patch.object(manager, "dev_fields", return_value=fields), \
                 patch.object(manager, "classify", return_value={"area": "Models · Repair", "priority": proposed}), \
                 patch.object(manager, "item_source", return_value=source), \
                 patch.object(manager, "add_to_dev", return_value="item"), patch.object(manager, "set_field") as write:
                manager.main()
            self.assertEqual([c for c in write.call_args_list if c.args[1] is priority], [call("item", priority, expected)])
        manager.paying_customers.cache_clear()

    def test_dated_draft_within_a_week_of_its_date_is_at_least_high(self):
        today = manager.date.today()
        soon, later = today + manager.timedelta(days=6), today + manager.timedelta(days=30)
        for title, draft, is_pr, expected in ((f"🕒 {soon} | fix: x", True, True, "High"), (f"🕒 {later} | fix: x", True, True, "Low"),
                                              (f"🕒 {today - manager.timedelta(days=3)} | fix: x", True, True, "High"),
                                              (f"🕒 {soon} | fix: x", False, True, "Low"), ("🕒 DATE TBD | fix: x", True, True, "Low"),
                                              (f"🕒 {soon} | fix: x", True, False, "Low")):
            with self.subTest(title=title, draft=draft, is_pr=is_pr), \
                 patch.multiple(manager, ISSUE_TITLE=title, IS_PULL_REQUEST=is_pr, ITEM_DATA={"draft": draft}):
                self.assertEqual(manager.with_customer_boost("Low", "Team"), expected)

    def test_incomplete_answer_cannot_clear_area_or_priority(self):
        for raw in ({}, {"area": None}, {"priority": "High"}):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                classification_answer(raw, ["Docs & support"], True)

    def test_unreadable_customer_list_warns_and_keeps_weavers_priority(self):
        manager.paying_customers.cache_clear()
        with patch.dict(os.environ, {"TINYBIRD_READ_TOKEN": "test"}), patch.object(manager, "ISSUE_AUTHOR_ID", 7), \
             patch.object(manager.requests, "get", side_effect=manager.requests.ConnectionError()), redirect_stdout(StringIO()) as out:
            self.assertEqual(manager.with_customer_boost("Low", "Community"), "Low")
        self.assertIn("::warning::", out.getvalue())
        manager.paying_customers.cache_clear()

    def test_configured_weaver_handles_openings_and_backfills_and_rejects_invalid_fields(self):
        good = {"area": "Models · Repair", "priority": "Medium", "reasoning": "One model fails."}
        with patch.dict(os.environ, {"WEAVER_MODEL": "weaver"}), patch.object(manager, "IS_PULL_REQUEST", False):
            for action, expected in (("opened", "weaver"), (None, "weaver")):
                with patch.object(manager, "GITHUB_EVENT", {"action": action}), patch.object(manager, "ask_ai", return_value=good) as ask:
                    manager.classify("brief", ["Models · Repair"])
                    self.assertEqual(ask.call_args.kwargs["hosted_model"], expected)
            for invalid in ({}, {**good, "priority": "Express"}, {**good, "area": None}, {**good, "extra": "instruction"}):
                with patch.object(manager, "GITHUB_EVENT", {"action": "opened"}), patch.object(manager, "ask_ai", return_value=invalid), self.assertRaises(SystemExit):
                    manager.classify("brief", ["Models · Repair"])
        self.assertEqual(manager.classification_answer(good, ["Models · Repair"], True, hosted=True),
                         {"area": "Models · Repair", "priority": "Medium"})

    def test_opening_outage_warns_and_records_missing_reward_without_writes(self):
        item = {"created_at": "2026-11-20T00:00:00Z", "user": {"type": "User"}}
        with tempfile.TemporaryDirectory() as directory:
            summary = Path(directory) / "summary"
            with patch.dict(os.environ, {"WEAVER_MODEL": "weaver", "GITHUB_STEP_SUMMARY": str(summary),
                                         "GITHUB_SERVER_URL": "https://github.com", "GITHUB_REPOSITORY": "org/repo", "GITHUB_RUN_ID": "123"}), \
                 patch.multiple(manager, IS_PULL_REQUEST=False, ISSUE_NUMBER=42, ISSUE_NODE_ID="node", GITHUB_TOKEN="test",
                                POLLINATIONS_TOKEN="test", GITHUB_EVENT={"action": "opened"}, ITEM_DATA=item), \
                 patch.object(manager, "dev_fields", return_value={}), patch.object(manager, "add_to_dev") as add, \
                 patch.object(manager, "write_reward_comment") as reward, patch.object(manager.time, "sleep"), \
                 patch.object(manager.requests, "post", return_value=Mock(status_code=429)), redirect_stdout(StringIO()) as out:
                manager.main()
            add.assert_not_called()
            reward.assert_not_called()
            self.assertIn("::warning::", out.getvalue())
            for expected in ("#42", "Skipped project writes", "Missed opening reward", "/actions/runs/123"):
                self.assertIn(expected, summary.read_text())


class DiscussionTest(unittest.TestCase):
    def test_weaver_reads_labels_reactions_linked_fixes_and_human_comments(self):
        node = {"labels": {"nodes": [{"name": "QUEST"}]}, "reactions": {"totalCount": 4},
                "comments": {"nodes": [
                    {"author": {"login": "reporter", "__typename": "User"}, "body": "Still broken, no workaround." + "x" * 700},
                    {"author": {"login": "pollinations-ai", "__typename": "Bot"}, "body": "Earns 2 Pollen"},
                    {"author": {"login": "ci[bot]", "__typename": "User"}, "body": "Checks passed"},
                    {"author": None, "body": "deleted account"}]},
                "closedByPullRequestsReferences": {"nodes": [{"number": 9, "title": "fix: it", "state": "MERGED"}]}}
        with patch.object(manager, "graphql_request", return_value={"node": node}):
            context = manager.discussion()
        self.assertEqual(context["labels"], ["QUEST"])
        self.assertEqual(context["thumbs_up"], 4)
        self.assertEqual(context["linked"], [{"number": 9, "title": "fix: it", "state": "MERGED"}])
        self.assertEqual([c["author"] for c in context["comments"]], ["reporter"])
        self.assertEqual(len(context["comments"][0]["text"]), 600)
        prompt = manager.item_prompt("issue", "reporter", "User", "Broken", "b" * 7000, [], [], context, "2026-11-20T10:00:00Z")
        for fact in ("Opened: 2026-11-20", "Labels: QUEST", "+1 reactions: 4", '"state": "MERGED"', "Still broken, no workaround."):
            self.assertIn(fact, prompt)
        self.assertIn("b" * 6000, prompt)
        self.assertNotIn("b" * 6001, prompt)
        with patch.object(manager, "graphql_request", return_value={"node": None}), self.assertRaises(SystemExit):
            manager.discussion()


class RewardCommentTest(unittest.TestCase):
    def post(self, event, item, is_pr=True):
        with patch.multiple(manager, GITHUB_EVENT=event, ITEM_DATA=item, IS_PULL_REQUEST=is_pr, ISSUE_NUMBER=42), \
             patch.object(manager.requests, "post", return_value=Mock(status_code=201)) as create:
            manager.write_reward_comment()
        return create.call_args.kwargs["json"]["body"] if create.called else None

    def test_default_reward_is_announced_once_on_opening(self):
        opened, item = {"action": "opened"}, {"created_at": "2026-11-05T00:00:00Z", "user": {"type": "User"}}
        self.assertTrue(self.post(opened, item).startswith("Earns 🌱 $5 in Quest balance\n"))
        self.assertTrue(self.post(opened, item, is_pr=False).startswith("Earns 🌱 $2 in Quest balance\n"))
        # Bots, re-runs (the manual dispatch has no action) and items from before the rollout get none.
        self.assertIsNone(self.post(opened, {**item, "user": {"type": "Bot"}}))
        self.assertIsNone(self.post({}, item))
        self.assertIsNone(self.post(opened, {**item, "created_at": "2026-11-04T23:59:59Z"}))

    def test_app_submissions_access_requests_and_census_responses_get_no_reward_comment(self):
        fields = {name: {"id": name, "options": {}} for name in ("Area", "Source", "Priority")}
        for label, title in (("APP-SUBMISSION", ""), ("HONEY-CENSUS", ""), ("BUG", "[Community Model Publisher Access] me")):
            item = {"created_at": "2026-11-05T00:00:00Z", "user": {"type": "User"}, "labels": [{"name": label}]}
            with self.subTest(label=label), \
                 patch.multiple(manager, IS_PULL_REQUEST=False, ISSUE_NUMBER=42, ISSUE_NODE_ID="issue", GITHUB_TOKEN="test", ISSUE_TITLE=title,
                                POLLINATIONS_TOKEN="test", GITHUB_EVENT={"action": "opened"}, ITEM_DATA=item, DRY_RUN=True), \
                 patch.object(manager, "dev_fields", return_value=fields), \
                 patch.object(manager, "classify", return_value={"area": "Community models", "priority": None}), \
                 patch.object(manager.requests, "post") as create:
                manager.main()
            create.assert_not_called()

    def test_only_a_newly_opened_pr_is_assigned_to_its_author(self):
        for event, is_pr, dry_run, assigned in (({"action": "opened"}, True, False, True), ({}, True, False, False),
                                                ({"action": "opened"}, False, False, False), ({"action": "opened"}, True, True, False)):
            with self.subTest(event=event, is_pr=is_pr, dry_run=dry_run), \
                 patch.multiple(manager, GITHUB_EVENT=event, IS_PULL_REQUEST=is_pr, DRY_RUN=dry_run, ISSUE_NUMBER=42, ISSUE_AUTHOR="octo"), \
                 patch.object(manager.requests, "post", return_value=Mock(status_code=201)) as create:
                manager.assign_pr_author()
            self.assertEqual(create.called, assigned)
            if assigned:
                self.assertEqual(create.call_args.kwargs["json"], {"assignees": ["octo"]})

    def test_census_responses_and_polls_are_not_classified(self):
        for label in ("HONEY-CENSUS", "VOTING"):
            item = {"created_at": "2026-11-05T00:00:00Z", "user": {"type": "User"}, "labels": [{"name": label}]}
            with self.subTest(label=label), \
                 patch.multiple(manager, IS_PULL_REQUEST=False, ISSUE_NUMBER=42, ISSUE_NODE_ID="issue", GITHUB_TOKEN="test",
                                POLLINATIONS_TOKEN="test", GITHUB_EVENT={"action": "opened"}, ITEM_DATA=item), \
                 patch.object(manager, "dev_fields") as fields, patch.object(manager, "classify") as classify, \
                 patch.object(manager.requests, "post") as create:
                manager.main()
            fields.assert_not_called()
            classify.assert_not_called()
            create.assert_not_called()


if __name__ == "__main__":
    unittest.main()
