const WRITE_USER_IDS = new Set([5099901, 36901823, 158852059, 74301576]);

function validId(value) {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
    );
}

function commandIn(value, command) {
    return (
        typeof value === "string" &&
        new RegExp(`(?:^|\\s)${command}(?=\\s|$)`).test(value)
    );
}

function hasCommand(eventName, event, command) {
    if (!event || typeof event !== "object") return null;

    if (eventName === "issue_comment") {
        if (
            !validId(event.issue?.number) ||
            typeof event.comment?.body !== "string"
        )
            return null;
        return commandIn(event.comment.body, command);
    }

    if (eventName === "pull_request_review_comment") {
        if (
            !validId(event.pull_request?.number) ||
            typeof event.comment?.body !== "string"
        )
            return null;
        return commandIn(event.comment.body, command);
    }

    if (eventName === "pull_request_review") {
        if (
            !validId(event.pull_request?.number) ||
            typeof event.review?.body !== "string"
        )
            return null;
        return commandIn(event.review.body, command);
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
        return (
            commandIn(event.issue.title, command) ||
            commandIn(event.issue.body ?? "", command)
        );
    }

    return null;
}

export function authorizePolli({
    eventName,
    event,
    actor,
    triggeringActor,
    mode,
}) {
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

    if (mode !== "write") return false;
    if (!hasCommand(eventName, event, "!polli")) return false;

    return WRITE_USER_IDS.has(event.sender.id);
}
