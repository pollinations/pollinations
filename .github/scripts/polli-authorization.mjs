const FOUNDER_IDS = new Set([5099901, 36901823]);
const PR_ONLY_USER_IDS = new Set([
    34513273, 204561696, 182555207, 189873015, 228371309,
]);

function validId(value) {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
    );
}

function commandIn(value) {
    return typeof value === "string" && /(?:^|\s)!askpolli(?=\s|$)/.test(value);
}

function commandTarget(eventName, event) {
    if (!event || typeof event !== "object") return null;

    if (eventName === "issue_comment") {
        if (
            !validId(event.issue?.number) ||
            typeof event.comment?.body !== "string"
        )
            return null;
        return {
            command: commandIn(event.comment.body),
            isPullRequest: Boolean(event.issue.pull_request),
        };
    }

    if (eventName === "pull_request_review_comment") {
        if (
            !validId(event.pull_request?.number) ||
            typeof event.comment?.body !== "string"
        )
            return null;
        return {
            command: commandIn(event.comment.body),
            isPullRequest: true,
        };
    }

    if (eventName === "pull_request_review") {
        if (
            !validId(event.pull_request?.number) ||
            typeof event.review?.body !== "string"
        )
            return null;
        return {
            command: commandIn(event.review.body),
            isPullRequest: true,
        };
    }

    if (eventName === "issues") {
        if (
            !["opened", "assigned"].includes(event.action) ||
            !validId(event.issue?.number) ||
            typeof event.issue?.title !== "string" ||
            (event.issue.body !== null && typeof event.issue.body !== "string")
        ) {
            return null;
        }
        return {
            command:
                commandIn(event.issue.title) ||
                commandIn(event.issue.body ?? ""),
            isPullRequest: false,
        };
    }

    return null;
}

export function authorizePolli({ eventName, event, actor, triggeringActor }) {
    if (
        !event ||
        typeof event !== "object" ||
        typeof actor !== "string" ||
        actor.length === 0
    )
        return false;
    if (
        triggeringActor !== actor ||
        event.sender?.login !== actor ||
        !validId(event.sender?.id)
    )
        return false;

    const target = commandTarget(eventName, event);
    if (!target?.command) return false;

    return (
        FOUNDER_IDS.has(event.sender.id) ||
        (target.isPullRequest && PR_ONLY_USER_IDS.has(event.sender.id))
    );
}
