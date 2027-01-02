const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { parse } = require("yaml");

const repository = join(__dirname, "../../..");
const workflow = parse(
    readFileSync(
        join(repository, ".github/workflows/apps-review-submissions.yml"),
        "utf8",
    ),
);
const { run } = workflow.jobs.requeue.steps.at(-1);

const REVIEW = "<!-- APP_PRE_REVIEW -->\n";
const CLOSED = `${REVIEW}- Quest #7 is not an open community quest.`;
const entry = (number, quest, labels, ...comments) => ({
    number,
    body: `### Quest\n\n#${quest}`,
    labels: labels.map((name) => ({ name })),
    comments: comments.map((body) => ({ body })),
});
const ENTRIES = JSON.stringify([
    entry(11, 7, ["APP-REVIEW"], `${REVIEW}Ready`),
    entry(12, 7, []), // its first review is still running
    entry(13, 8, ["APP-REVIEW"], `${REVIEW}Ready`),
    entry(14, 7, ["APP-REVIEW", "APP-APPROVED"], `${REVIEW}Ready`),
    entry(21, 7, ["APP-NEEDS-INFO"], CLOSED, "Is it closed?"),
    entry(22, 7, ["APP-NEEDS-INFO"], CLOSED, `${REVIEW}- Add the badge.`),
    entry(23, 7, ["APP-NEEDS-INFO", "APP-APPROVED"], CLOSED),
]);

// Runs the real step; only the wait and GitHub's answers are replaced.
// The quest's state is answered only for quest 7 and only after the wait.
function requeue(state) {
    const stubs = `
waited=
sleep() { waited=$1; }
gh() {
    case "$*" in
        "issue view 7 "*) [ "$waited" = 180 ] && echo ${state} ;;
        "issue list "*) printf '%s' "$ENTRIES" ;;
        "workflow run "*) echo "\${@: -1}" ;;
    esac
}
`;
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", stubs + run], {
        cwd: repository,
        encoding: "utf8",
        env: {
            ...process.env,
            GITHUB_REPOSITORY: "owner/repo",
            QUEST: "7",
            ENTRIES,
        },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n");
}

test("reviews a closed quest's entries, unless approved or needing information", () => {
    assert.deepEqual(requeue("CLOSED"), ["issue_number=11", "issue_number=12"]);
});

test("reviews a reopened quest's entries that were told it is closed", () => {
    assert.deepEqual(requeue("OPEN"), ["issue_number=21"]);
});
