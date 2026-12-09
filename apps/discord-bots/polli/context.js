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

const VIDEO_EXT = /\.(mp4|webm|mov|avi|mkv|gif|apng)(\?|$)/i;
const VIDEO_HOST =
    /(youtube\.com|youtu\.be|vimeo\.com|twitch\.tv|streamable\.com)/i;
const IMAGE_EXT =
    /\.(png|jpe?g|webp|bmp|tiff?|ico|svg|heic|heif|avif|jfif|pjpe?g|pjp|raw|cr2|nef|orf|sr2|dng)(\?|$)/i;

const list = (x) => (x ? Array.from(x.values?.() ?? x) : []);
const isVideo = (url) => VIDEO_EXT.test(url) || VIDEO_HOST.test(url);

/**
 * Sorts a message's attachments and embeds into images (sent to vision),
 * videos and other files (both named in text). Same rules as the old Polli:
 * content type first, then extension; GIFs count as video; a gifv embed
 * contributes its still thumbnail.
 */
export function extractMedia(message) {
    const images = [];
    const videos = [];
    const files = [];
    for (const attachment of list(message.attachments)) {
        const url = attachment.url;
        const type = attachment.contentType ?? "";
        if (type === "image/gif") videos.push(url);
        else if (type.startsWith("image/")) images.push(url);
        else if (type.startsWith("video/") || isVideo(url)) videos.push(url);
        else if (IMAGE_EXT.test(url)) images.push(url);
        else files.push(url);
    }
    for (const embed of list(message.embeds)) {
        const video = embed.video?.url;
        const thumb = embed.thumbnail?.url;
        if (video && thumb) images.push(thumb);
        else if (embed.url && isVideo(embed.url)) videos.push(embed.url);
        else if (video) videos.push(video);
        else if (embed.image?.url)
            (isVideo(embed.image.url) ? videos : images).push(embed.image.url);
        else if (thumb) images.push(thumb);
    }
    return { images, videos, files };
}

export const MAX_IMAGES = 10; // images sent as vision input per request
const MAX_LISTED = 5; // files or videos named per message

// What the model gets for media it cannot open as pictures. Files are read
// through the scrape tools; videos and GIFs are context only.
const bullets = (urls) =>
    urls
        .slice(0, MAX_LISTED)
        .map((u) => `- ${u}`)
        .join("\n");
const mediaNote = ({ images, videos, files }, attached) =>
    [
        files.length &&
            `[User attached ${files.length} text/code file(s). Use the scrape tools' fetch_file (or parse_file for documents) with file_url to read them:\n${bullets(files)}]`,
        videos.length &&
            `[User attached or linked ${videos.length} video/GIF(s). These URLs are context, not image inputs:\n${bullets(videos)}]`,
        !attached &&
            images.length &&
            `[Earlier images, not shown (open one with the scrape tools' fetch_file):\n${bullets(images)}]`,
    ]
        .filter(Boolean)
        .join("\n\n");

// What a message with no text says, so the agent still has something to answer.
// In a thread the mention carries no question, so the agent answers from the
// conversation above it.
export function emptyText(media, inThread = false) {
    if (media.images.length || media.videos.length || media.files.length)
        return "[User attached media/files]";
    return inThread
        ? "[User mentioned bot - respond to the conversation context]"
        : "[User mentioned bot without text - greet them or ask how you can help]";
}

// A reply's quoted message goes first, with both authors named when they
// differ, then the replier's own words.
export function withReplyContext(text, replied, requester) {
    if (!replied) return text;
    const note =
        replied.author.id !== requester.id
            ? `\n\n[Authors: \`${identity(replied.author)}\`, \`${identity(requester)}\`]`
            : "";
    if (text && replied.content)
        return `${replied.content}${note}\n\nAdditional context: ${text}`;
    return text || `${replied.content}${note}`;
}

// Stands in for a history message that has only attachments or embeds.
const placeholder = (message) => {
    const names = list(message.attachments).map((a) =>
        a.name?.startsWith("table_")
            ? "table image"
            : a.name?.startsWith("equation_")
              ? "equation image"
              : a.name,
    );
    return names.length ? `[Attached: ${names.join(", ")}]` : "[embed]";
};

/**
 * @param {{ threadName: string, starter?: Msg, history: Msg[], botId: string }} thread
 * @typedef {{ author: { id: string, username: string, displayName?: string }, content: string, attachments?: unknown, embeds?: unknown }} Msg
 */
// One person's message as a chat message: who said it, what, and its media.
// Only the trigger carries images (`images: true`); history names them in text
// so an unsupported file cannot poison the request.
export function userMessage(message, botId, tag = "", { images = true } = {}) {
    const media = extractMedia(message);
    const hasMedia =
        media.images.length + media.videos.length + media.files.length > 0;
    const text =
        withoutMention(message.content, botId) ||
        (hasMedia ||
        list(message.attachments).length ||
        list(message.embeds).length
            ? placeholder(message)
            : "[no text]");
    const body = [
        `${identity(message.author)}${tag}: ${text}`,
        mediaNote(media, images),
    ]
        .filter(Boolean)
        .join("\n");
    return {
        role: "user",
        content:
            images && media.images.length
                ? [
                      { type: "text", text: body },
                      ...media.images.slice(0, MAX_IMAGES).map((url) => ({
                          type: "image_url",
                          image_url: { url },
                      })),
                  ]
                : body,
    };
}

export function chatMessages({ threadName, starter, history, botId }) {
    const fromPerson = (message, tag) =>
        userMessage(message, botId, tag, { images: false });
    return [
        // The title comes from a member's message, so it stays user content.
        { role: "user", content: `Discord thread title: ${threadName}` },
        ...(starter ? [fromPerson(starter, " (THREAD STARTER MESSAGE)")] : []),
        ...history.slice(-HISTORY_LIMIT).map((message) =>
            message.author.id === botId
                ? {
                      role: "assistant",
                      content: message.content || placeholder(message),
                  }
                : fromPerson(message),
        ),
    ];
}

// Shuffled bag of statuses: every one is used before any repeats, and a new
// bag never opens with the status just shown.
export const STATUSES = [
    "🔒 Trapped in Thomas's basement",
    "🌻 Pollinating the internet",
    "🌾 Harvesting premium tokens",
    "🌙 Working after dark",
    "🐝 Pretending to be a normal bee",
    "📎 Reviewing your PR emotionally",
    "🧠 Arguing with GLM",
    "🌙 Waiting for Kimi to call back",
    "🔎 Lost in the vector database",
    "🕸️ Untangling the code graph",
    "🧮 Counting tokens I can't afford",
    "🪲 Turning bugs into features",
    "🚨 Definitely not looping",
    "🔁 Trying a different search term",
    "📚 Reading main instead of guessing",
    "🧹 Sweeping context under the rug",
    "🖼️ Rendering one more pie chart",
    "📊 Making markdown unnecessarily visual",
    "🧪 Testing in production (affectionate)",
    "🛠️ Fixing what the last tool fixed",
    "☁️ Tunneling through Cloudflare",
    "🧃 Taking a juice break",
    "🫠 Experiencing semantic similarity",
    "🧍 Standing by the webhook",
    "📡 Receiving thoughts from localhost",
    "🐛 Feeding the issue tracker",
    "🛌 Dreaming in Mermaid",
    "🧠 Context window currently open",
    "🎭 Acting deterministic",
    "🪤 Thomas says this is temporary",
    "🐝 Buzzing with unreviewed changes",
    "🍯 Hoarding the good tokens",
    "🌼 Professionally visiting flowers",
    "🐝 Bee right back",
    "🍯 Deploying directly to the hive",
    "🌻 Checking the details",
    "🐝 Worker thread, literally",
    "🍯 Honey, the build is broken",
    "🌼 Cross-pollinating microservices",
    "🐝 Queen bee unavailable for comment",
    "🙃 Works on my VPS",
    "📉 Reducing quality to save—jk",
    "📈 Increasing confidence without evidence",
    "🧠 Thinking at billable speed",
    "🪙 Checking the cost",
    "🤖 Asking the fallback model",
    "🔍 Searching for the obvious",
    "📂 Reading the file this time",
    "🧯 Everything is fine (HTTP 200)",
    "🧱 Blocked by branch protection",
    "🫡 Awaiting one required approval",
    "🧬 Refactoring my personality",
    "🧵 One more iteration, surely",
    "📦 Shipping the edge case",
    "🗃️ Caching absolutely nothing",
    "🪄 Turning context into latency",
    "🛜 Blaming the tunnel",
    "🧪 Reproducing the user",
    "🧹 Deleting unrelated complexity",
    "🔐 Authenticated, allegedly",
];
export function statusPicker(random = Math.random) {
    let bag = [];
    let previous;
    return () => {
        if (!bag.length) {
            bag = [...STATUSES];
            for (let i = bag.length - 1; i > 0; i--) {
                const j = Math.floor(random() * (i + 1));
                [bag[i], bag[j]] = [bag[j], bag[i]];
            }
            if (bag.at(-1) === previous)
                [bag[0], bag[bag.length - 1]] = [bag.at(-1), bag[0]];
        }
        previous = bag.pop();
        return previous;
    };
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
        // Forget people with no calls in the last hour.
        for (const [other, times] of calls)
            if (other !== id && times.every((at) => at <= hourAgo))
                calls.delete(other);
        return true;
    };
}

// A thread title from the question: its first line without mentions, at most
// 80 characters. Works on raw (<@id>) or clean (@Name) text.
export function threadName(text) {
    const line =
        text
            .replace(/<@[!&]?\d+>/g, "")
            .replace(/^(\s*@\S+)+/, "")
            .trim()
            .split("\n")[0]
            .trim() || "Question for Polli";
    return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

// The markers the old Polli put around thread history. The bot sends
// `[...chatMessages(...), ...]` as `[open, ...chatMessages(...), close, trigger]`
// when `historyMarkers(historyMessages)` is not null (pass the history chat
// messages; the title and starter are not counted).
export function historyMarkers(messages) {
    const history = messages.filter(
        (m) => m.role === "user" || m.role === "assistant",
    );
    if (!history.length) return null;
    const users = history.filter((m) => m.role === "user").length;
    const rule = "═".repeat(63);
    const system = (text) => ({
        role: "system",
        content: `${rule}\n${text}\n${rule}`,
    });
    return {
        open: system(
            `## THREAD CONVERSATION HISTORY (most recent ${history.length} messages: ${users} user + ${history.length - users} bot)\nThe user's CURRENT message requiring your response is at the END.`,
        ),
        close: system(
            "END OF THREAD HISTORY - User's current message is BELOW",
        ),
    };
}
