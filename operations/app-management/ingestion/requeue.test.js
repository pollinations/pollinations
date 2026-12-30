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

// Runs the real step; only the wait and GitHub's answers are replaced.
// The quest's state is answered only for quest 7 and only after the wait.
function requeue(state) {
    const issues = JSON.stringify([
        { number: 11, body: "### Quest\n\n#7" },
        { number: 12, body: "### Quest\n\n#8" },
    ]);
    const stubs = `
waited=
sleep() { waited=$1; }
gh() {
    case "$1 $2" in
        "issue view") [ "$waited $3" = "180 7" ] && echo ${state} ;;
        "issue list") printf '%s' '${issues}' ;;
        "workflow run") echo "$*" ;;
    esac
}
`;
    const result = spawnSync("bash", ["-e", "-c", stubs + run], {
        cwd: repository,
        encoding: "utf8",
        env: { ...process.env, GITHUB_REPOSITORY: "owner/repo", QUEST: "7" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
}

test("reviews a closed quest's entries, unless the quest was reopened", () => {
    assert.match(requeue("CLOSED"), /^workflow run .* issue_number=11\n$/);
    assert.equal(requeue("OPEN"), "");
});
