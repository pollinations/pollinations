// How a Discord thread becomes a chat request, as the current Polli does it:
// the thread's name, the message it started from, then its history oldest
// first, with every person labelled "Display Name (@username)".

export const HISTORY_LIMIT = 50;
export const DISCORD_MESSAGE_LIMIT = 2000;

export const identity = (author) =>
    `${author.displayName ?? author.username} (@${author.username})`;

// Drops the bot's own user and role mentions so the agent sees only the
// question. The role mention uses <@&id>, not <@id>.
const withoutMention = (text, botId, botRoleId) => {
    let cleaned = text.replaceAll(new RegExp(`<@!?${botId}>`, "g"), "");
    if (botRoleId)
        cleaned = cleaned.replaceAll(new RegExp(`<@&${botRoleId}>`, "g"), "");
    return cleaned.trim();
};

// The question being answered goes last (history is oldest first). In a busy
// thread the fetched history can be newer than it, so it is added even when
// missing; a thread's starter is already sent on its own.
export function withTrigger(history, trigger, starter) {
    if (starter?.id === trigger.id) return history;
    return [
        ...history
            .filter((message) => message.id !== trigger.id)
            .slice(1 - HISTORY_LIMIT),
        trigger,
    ];
}

/**
 * @param {{ threadName: string, starter?: Msg, history: Msg[], botId: string, botRoleId?: string }} thread
 * @typedef {{ id?: string, author: { id: string, username: string, displayName?: string }, content: string }} Msg
 */
export function chatMessages({
    threadName,
    starter,
    history,
    botId,
    botRoleId,
}) {
    const fromPerson = (message) => ({
        role: "user",
        content: `${identity(message.author)}: ${withoutMention(message.content, botId, botRoleId) || "[no text]"}`,
    });
    const fromMessage = (message) =>
        message.author.id === botId
            ? { role: "assistant", content: message.content }
            : fromPerson(message);
    return [
        // The title comes from a member's message, so it stays user content.
        { role: "user", content: `Discord thread title: ${threadName}` },
        ...(starter ? [fromMessage(starter)] : []),
        // fetchStarterMessage returns the parent message; a thread can also
        // carry a starter copy, so keep it out of the history.
        ...history
            .filter((message) => !starter?.id || message.id !== starter.id)
            .slice(-HISTORY_LIMIT)
            .map(fromMessage),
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
        // Only remove images that fit in the attachment batch. An 11th image
        // stays as a link rather than disappearing from both places.
        .replace(HOSTED_IMAGE, (image, url) =>
            images.includes(url) ? "" : image,
        )
        .replace(HOSTED_LINK, (link, labelled, bare) =>
            images.includes(labelled ?? bare) ? "" : link,
        );
    return { text: rest.trim(), images };
}

// Allows each id at most `limit` calls in any rolling hour.
export function hourlyLimit(
    limit,
    now = () => Date.now(),
    maxEntries = 10_000,
) {
    const calls = new Map();
    return (id) => {
        const current = now();
        const hourAgo = current - 3_600_000;
        if (calls.size >= maxEntries) {
            for (const [key, timestamps] of calls) {
                const active = timestamps.filter((at) => at > hourAgo);
                if (active.length === 0) calls.delete(key);
                else calls.set(key, active);
            }
        }
        const recent = (calls.get(id) ?? []).filter((at) => at > hourAgo);
        if (recent.length >= limit) {
            calls.set(id, recent);
            return false;
        }
        if (!calls.has(id) && calls.size >= maxEntries) {
            const oldest = calls.keys().next().value;
            if (oldest !== undefined) calls.delete(oldest);
        }
        calls.set(id, [...recent, current]);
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
