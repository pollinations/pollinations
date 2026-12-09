// The expected role policy, written out independently of the code under test
// (old Polli tool_filters.py ADMIN_ACTIONS plus the collaborator tier).
// 0 member, 1 collaborator, 2 admin.
const each = (names, rank) => Object.fromEntries(names.map((n) => [n, rank]));

export const ACTION_ROLE_FOR_TESTS = {
    github_issue: {
        ...each(
            [
                "get",
                "search",
                "list_labels",
                "list_milestones",
                "get_sub_issues",
                "get_parent",
            ],
            0,
        ),
        ...each(["create", "comment"], 0),
        ...each(
            ["close", "reopen", "label", "unlabel", "assign", "unassign"],
            1,
        ),
        ...each(
            [
                "edit",
                "milestone",
                "lock",
                "link",
                "create_sub_issue",
                "add_sub_issue",
                "remove_sub_issue",
            ],
            2,
        ),
    },
    github_pr: {
        ...each(
            [
                "get",
                "get_files",
                "get_diff",
                "get_checks",
                "get_commits",
                "get_threads",
                "get_review_comments",
            ],
            0,
        ),
        ...each(["comment"], 0),
        ...each(
            [
                "request_review",
                "remove_reviewer",
                "approve",
                "request_changes",
                "merge",
                "update",
                "create",
                "convert_to_draft",
                "ready_for_review",
                "update_branch",
                "inline_comment",
                "suggest",
                "resolve_thread",
                "unresolve_thread",
                "enable_auto_merge",
                "disable_auto_merge",
                "close",
                "reopen",
            ],
            2,
        ),
    },
    github_project: {
        ...each(["list", "view", "list_items", "get_item"], 0),
        ...each(["add", "remove", "set_status", "set_field"], 2),
    },
};
