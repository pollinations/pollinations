/** One server-run tool call, and its result when the agent reports one. */
export type AgentToolCall = {
    type: "tool";
    callId: string;
    /** The exact name the API sent, such as mcp__pollinations__generateAudio. */
    name: string;
    arguments: unknown;
    result?: { output: unknown; isError?: boolean };
};

/** A file attached to a prompt, once uploaded: images, audio and video. */
export type AgentAttachment = {
    url: string;
    mediaType: string;
    filename: string;
};

export type AgentItem = AgentToolCall | { type: "text"; text: string };

export type AgentTurn = {
    id: string;
    prompt: string;
    /** Files attached to the prompt, and their links once uploaded. */
    files?: File[];
    attachments?: AgentAttachment[];
    /** Tool calls and text, in the order the agent sent them. */
    items: AgentItem[];
    status: "running" | "done" | "stopped" | "interrupted";
    /** Why the reply was interrupted, when the API said. */
    error?: string;
    /** A finished reply's own items, sent back unchanged on later turns. */
    output?: unknown[];
    /** When the latest run began and ended, for the time it took. */
    startedAt?: number;
    endedAt?: number;
};

/**
 * A user turn as chat parts: the text first, then each attachment. An agent
 * sees an image but not its link, so with `linkImages` the image is followed
 * by a plain file part that gives its tools the link.
 */
export function userParts(
    turn: Pick<AgentTurn, "prompt" | "attachments">,
    linkImages = false,
) {
    return [
        { type: "text", text: turn.prompt },
        ...(turn.attachments ?? []).flatMap(({ url, mediaType, filename }) => [
            { type: "file", url, mediaType, filename },
            ...(linkImages && mediaType.startsWith("image/")
                ? [{ type: "file", url, filename }]
                : []),
        ]),
    ];
}

export function replyText(turn: AgentTurn): string {
    return turn.items
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n\n");
}
