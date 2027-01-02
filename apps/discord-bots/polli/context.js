// How a Discord thread becomes a chat request, as the current Polli does it:
// the thread's name, the message it started from, then its history oldest
// first, with every person labelled "Display Name (@username)".

export const HISTORY_LIMIT = 50;
export const DISCORD_MESSAGE_LIMIT = 2000;

// Blank or invisible display names would leave an empty or garbled label.
const invisibleName = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*$/u;
const displayName = (author) => {
    const name = author.displayName?.trim();
    return name && !invisibleName.test(name) ? name : undefined;
};

export const identity = (author) =>
    `${displayName(author) ?? author.username} (@${author.username})`;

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

const MAX_IMAGES = 10;
const QUOTE_LIMIT = 500;

// A reply has reference type 0, Discord's default when the field is absent. A
// forward (type 1) carries its own snapshot, so it is never resolved.
export const isReply = (message) =>
    Boolean(message.reference?.messageId) &&
    (message.reference.type ?? 0) === 0;

// The messages that the question and the thread's starter reply to. Both can
// sit in the parent channel, outside the thread's own history.
export async function replyTargets(trigger, starter) {
    const replies = [
        trigger,
        ...(starter && starter.id !== trigger.id ? [starter] : []),
    ].filter(isReply);
    const targets = await Promise.all(
        replies.map((message) => message.fetchReference().catch(() => null)),
    );
    return targets.filter(Boolean);
}

// Formats vision models accept; other images (SVG, HEIC, ...) go as links.
const PICTURE_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
]);

// A message's attachments: pictures go to the model as images, anything else
// is named with its link so the agent can read it with its own tools.
function attachmentsOf(message) {
    const all = [...(message.attachments?.entries() ?? [])].map(
        ([id, attachment]) => ({ id, ...attachment }),
    );
    const isPicture = (a) => PICTURE_TYPES.has(a.contentType?.split(";")[0]);
    return {
        images: all.filter(isPicture),
        files: all.filter((a) => !isPicture(a)),
    };
}

/**
 * @param {{ threadName: string, starter?: Msg, history: Msg[], botId: string, botRoleId?: string, repliedTo?: (message: Msg) => Msg | undefined }} thread
 * @typedef {{ id?: string, author: { id: string, username: string, displayName?: string }, content: string, attachments?: Map<string, { url: string, name: string, contentType?: string | null }>, reference?: { type?: number, messageId?: string } | null }} Msg
 */
export function chatMessages({
    threadName,
    starter,
    history,
    botId,
    repliedTo = () => undefined,
    botRoleId,
}) {
    // A request carries at most MAX_IMAGES pictures, each attachment once
    // (Discord can sign the same one with different URLs). Messages are read
    // newest first, so the newest keep theirs.
    const sent = new Set();
    const send = (image) => {
        if (sent.has(image.id) || sent.size >= MAX_IMAGES) return false;
        sent.add(image.id);
        return true;
    };
    const fromPerson = (message) => {
        const text = withoutMention(message.content, botId, botRoleId);
        const { images, files } = attachmentsOf(message);
        const replied = isReply(message) ? repliedTo(message) : undefined;
        const quoted = replied
            ? attachmentsOf(replied)
            : { images: [], files: [] };
        const lines = [
            `${identity(message.author)}: ${text || (images.length || files.length ? "" : "[no text]")}`.trimEnd(),
            ...files.map((file) => `[attached file: ${file.name} ${file.url}]`),
        ];
        if (replied)
            lines.unshift(
                `[In reply to ${identity(replied.author)}: ${withoutMention(replied.content, botId, botRoleId).slice(0, QUOTE_LIMIT) || "[no text]"}]`,
                ...quoted.files.map(
                    (file) =>
                        `[file in that message: ${file.name} ${file.url}]`,
                ),
            );
        const pictures = [...images, ...quoted.images].filter(send);
        const content = lines.join("\n");
        return {
            role: "user",
            content: pictures.length
                ? [
                      { type: "text", text: content },
                      ...pictures.map(({ url }) => ({
                          type: "image_url",
                          image_url: { url },
                      })),
                  ]
                : content,
        };
    };
    const fromMessage = (message) =>
        message.author.id === botId
            ? { role: "assistant", content: message.content }
            : fromPerson(message);
    const thread = [
        ...(starter ? [starter] : []),
        // fetchStarterMessage returns the parent message; a thread can also
        // carry a starter copy, so keep it out of the history.
        ...history
            .filter((message) => !starter?.id || message.id !== starter.id)
            .slice(-HISTORY_LIMIT),
    ];
    return [
        // The title comes from a member's message, so it stays user content.
        { role: "user", content: `Discord thread title: ${threadName}` },
        ...thread.toReversed().map(fromMessage).toReversed(),
    ];
}

// The question on its own, to ask again after a safety block, without the
// title, history or quoted reply. Undefined when there was nothing older: the
// question opened the thread, so even the title is its own text.
export function withoutThread(request, trigger) {
    const { starter, botId, botRoleId, repliedTo } = request;
    const quotes = isReply(trigger) && repliedTo(trigger);
    if (starter?.id === trigger.id && !quotes) return undefined;
    return chatMessages({
        threadName: "",
        history: [trigger],
        botId,
        botRoleId,
    }).slice(1);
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
