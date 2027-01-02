#!/usr/bin/env node

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { downloadScreenshot, screenshotErrors } = require("./screenshot.js");
const {
    buildApp,
    findCatalogDuplicate,
    parseSubmission,
    validateSubmission,
} = require("./submission.js");

const ISSUE_NUMBER = process.env.ISSUE_NUMBER;
const ISSUE_AUTHOR = process.env.ISSUE_AUTHOR;

function gh(args) {
    return execFileSync("gh", args, { encoding: "utf8" }).trim();
}

// The review comment carries this hash, so an approval only publishes the text it describes.
function bodyHash(body) {
    return createHash("sha256")
        .update(
            String(body || "")
                .replace(/\r\n/g, "\n")
                .trim(),
        )
        .digest("hex");
}

function reviewedHash(botId) {
    return gh([
        "api",
        "--paginate",
        `/repos/pollinations/pollinations/issues/${ISSUE_NUMBER}/comments?per_page=100`,
        "--jq",
        `.[] | select(.user.id == ${Number(botId)}) | .body | scan("<!-- reviewed:([0-9a-f]{64}) -->")[0]`,
    ])
        .split("\n")
        .pop();
}

function isOpenQuest(number) {
    let issue;
    try {
        issue = JSON.parse(
            gh([
                "issue",
                "view",
                number,
                "--repo",
                "pollinations/pollinations",
                "--json",
                "state,labels",
            ]),
        );
    } catch {
        return false;
    }
    return (
        issue.state === "OPEN" &&
        issue.labels.some((label) => label.name === "QUEST")
    );
}

async function main() {
    if (!/^\d+$/.test(ISSUE_NUMBER || ""))
        throw new Error("ISSUE_NUMBER must be numeric");
    if (!/^[A-Za-z0-9-]+$/.test(ISSUE_AUTHOR || ""))
        throw new Error("ISSUE_AUTHOR is invalid");

    const githubUser = JSON.parse(gh(["api", `/users/${ISSUE_AUTHOR}`]));
    if (!Number.isInteger(githubUser.id))
        throw new Error("Issue author has no numeric GitHub user ID");

    const issue = Object.hasOwn(process.env, "ISSUE_BODY")
        ? {
              body: process.env.ISSUE_BODY,
              createdAt: process.env.ISSUE_CREATED_AT,
              url: process.env.ISSUE_URL,
          }
        : JSON.parse(
              gh([
                  "issue",
                  "view",
                  ISSUE_NUMBER,
                  "--repo",
                  "pollinations/pollinations",
                  "--json",
                  "body,createdAt,url",
              ]),
          );
    if (!issue.createdAt || !issue.url)
        throw new Error("Issue snapshot metadata is incomplete");
    const submission = parseSubmission(issue.body);
    const errors = validateSubmission(submission);
    const hash = bodyHash(issue.body);
    const reviewed = process.env.BOT_ID && reviewedHash(process.env.BOT_ID);
    if (reviewed && reviewed !== hash)
        errors.push(
            "The issue changed after the last review. Approve it again once the new review is posted.",
        );
    if (submission.screenshotUrl) {
        try {
            errors.push(
                ...(await screenshotErrors(
                    await downloadScreenshot(submission.screenshotUrl),
                )),
            );
        } catch (error) {
            errors.push(
                error instanceof RangeError
                    ? error.message
                    : "Screenshot could not be downloaded; upload it again in the Screenshot field.",
            );
        }
    }
    const duplicate = findCatalogDuplicate(
        submission,
        undefined,
        githubUser.id,
    );
    if (duplicate) {
        errors.push(
            `This app appears to already be listed as ${duplicate.name} in operations/app-management/app.json.`,
        );
    }
    const pendingIssues = JSON.parse(
        gh([
            "issue",
            "list",
            "--repo",
            "pollinations/pollinations",
            "--state",
            "open",
            "--label",
            "APP-SUBMISSION",
            "--limit",
            "500",
            "--json",
            "number,body,url,author",
        ]),
    );
    const pendingDuplicate = pendingIssues.find((candidate) => {
        if (String(candidate.number) === ISSUE_NUMBER) return false;
        const parsed = parseSubmission(candidate.body);
        return findCatalogDuplicate(
            submission,
            [
                {
                    name: parsed.name,
                    url: parsed.appUrl,
                    repositoryUrl: parsed.repoUrl,
                    githubUserId: candidate.author?.id || "",
                },
            ],
            // The pending issue's `author.id` is the numeric GitHub user id,
            // the same field the catalog stores as githubUserId (see the
            // catalog check above); a node id never matches it.
            githubUser.id,
        );
    });
    if (pendingDuplicate) {
        errors.push(
            `This app appears to duplicate open submission #${pendingDuplicate.number}: ${pendingDuplicate.url}`,
        );
    }

    if (/^\d+$/.test(submission.quest) && !isOpenQuest(submission.quest)) {
        errors.push(
            `Quest #${submission.quest} is not an open community quest. Enter an open quest or leave the Quest field empty.`,
        );
    }

    const approvedDate =
        process.env.APPROVED_DATE || new Date().toISOString().slice(0, 10);
    const metadata = {
        githubUsername: ISSUE_AUTHOR,
        githubUserId: githubUser.id,
        submittedDate: issue.createdAt.slice(0, 10),
        issueUrl: issue.url,
        approvedDate,
    };

    const result = {
        valid: errors.length === 0,
        errors,
        bodyHash: hash,
        submission,
        metadata,
        app: errors.length === 0 ? buildApp(submission, metadata) : null,
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.valid) process.exitCode = 2;
}

main().catch((error) => {
    process.stdout.write(
        `${JSON.stringify({ valid: false, system_error: error.message })}\n`,
    );
    process.exitCode = 1;
});
