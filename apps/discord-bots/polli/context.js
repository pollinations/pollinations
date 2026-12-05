// How a Discord thread becomes a chat request, as the current Polli does it:
// the thread's name, the message it started from, then its history oldest
// first, with every person labelled "Display Name (@username)".

export const HISTORY_LIMIT = 50;
export const DISCORD_MESSAGE_LIMIT = 2000;

export const identity = (author) =>
    `${author.displayName ?? author.username} (@${author.username})`;

// Drops the bot's own mention so the agent sees only the question.
const withoutMention = (text, botId) =>
    text.replaceAll(new RegExp(`<@!?${botId}>`, "g"), "").trim();

/**
 * @param {{ threadName: string, starter?: Msg, history: Msg[], botId: string }} thread
 * @typedef {{ author: { id: string, username: string, displayName?: string }, content: string }} Msg
 */
export function chatMessages({ threadName, starter, history, botId }) {
    const fromPerson = (message) => ({
        role: "user",
        content: `${identity(message.author)}: ${withoutMention(message.content, botId) || "[no text]"}`,
    });
    return [
        // The title comes from a member's message, so it stays user content.
        { role: "user", content: `Discord thread title: ${threadName}` },
        ...(starter ? [fromPerson(starter)] : []),
        ...history
            .slice(-HISTORY_LIMIT)
            .map((message) =>
                message.author.id === botId
                    ? { role: "assistant", content: message.content }
                    : fromPerson(message),
            ),
    ];
}

// Gen adds a <details type="tool_calls"> block per tool call for chat UIs that
// fold them away (gen.pollinations.ai/src/text/agents/mcp.ts); Discord would
// show them raw. Only Gen's exact wrapper, with the blank lines around it, is
// removed: its attributes and output are HTML-escaped, so markup the answer
// quotes never matches. Media links Gen adds after a block stay.
const TOOL_CALL =
    /\n\n<details type="tool_calls" done="true" id="[^"]*" name="[^"]*" arguments="[^"]*">\n<summary>Tool (?:Executed|Failed)<\/summary>\n[^<]*\n<\/details>\n\n/g;
export const withoutToolCalls = (text) =>
    text.replace(TOOL_CALL, "\n\n").trim();

// Gen writes each image a tool returns as ![label](<url>), which Discord
// shows as text. Images hosted on media.pollinations.ai are taken out of the
// text to be attached instead; the bot never downloads other hosts' URLs.
const HOSTED_IMAGE =
    /!\[[^\]]*\]\(<?(https:\/\/media\.pollinations\.ai\/[A-Za-z0-9._-]+)>?\)(?:\n\n)?/g;
// A labelled link or a bare URL to a media.pollinations.ai file.
const HOSTED_LINK =
    /\[[^\]]*\]\(<?(https:\/\/media\.pollinations\.ai\/[A-Za-z0-9._-]+)>?\)|<?(https:\/\/media\.pollinations\.ai\/[A-Za-z0-9._-]+)>?/g;
export function splitImages(text) {
    const images = [
        ...new Set([...text.matchAll(HOSTED_IMAGE)].map((match) => match[1])),
    ].slice(0, 10);
    // The model sometimes links an attached image itself ([see it](url)), and
    // Discord would preview that link too; the attachment stays the only copy.
    const rest = text
        .replace(HOSTED_IMAGE, "")
        .replace(HOSTED_LINK, (link, labelled, bare) =>
            images.includes(labelled ?? bare) ? "" : link,
        );
    return { text: rest.trim(), images };
}

// Allows each id at most `limit` calls in any rolling hour.
export function hourlyLimit(limit, now = () => Date.now()) {
    const calls = new Map();
    return (id) => {
        const hourAgo = now() - 3_600_000;
        const recent = (calls.get(id) ?? []).filter((at) => at > hourAgo);
        if (recent.length >= limit) return false;
        calls.set(id, [...recent, now()]);
        return true;
    };
}

// A slice boundary between a high and low surrogate would leave both halves
// ill-formed; move the boundary before the pair instead.
function safeEnd(text, end) {
    if (end <= 0 || end >= text.length) return end;
    const before = text.charCodeAt(end - 1);
    const after = text.charCodeAt(end);
    return before >= 0xd800 &&
        before <= 0xdbff &&
        after >= 0xdc00 &&
        after <= 0xdfff
        ? end - 1
        : end;
}

// Splits a reply into Discord-sized messages, at paragraph or line breaks
// where possible.
export function splitReply(text, limit = DISCORD_MESSAGE_LIMIT - 100) {
    const parts = [];
    let rest = text.trim();
    while (rest.length > limit) {
        const window = rest.slice(0, limit);
        const cut = Math.max(
            window.lastIndexOf("\n\n"),
            window.lastIndexOf("\n"),
        );
        const end = safeEnd(rest, cut > limit / 2 ? cut : limit);
        parts.push(rest.slice(0, end).trim());
        rest = rest.slice(end).trim();
    }
    if (rest) parts.push(rest);
    return parts;
}

// A thread title from the question: its first line, at most 80 characters.
export function threadName(text) {
    const line = text.split("\n")[0].trim() || "Question for Polli";
    if (line.length <= 80) return line;
    return `${line.slice(0, safeEnd(line, 77))}...`;
}
