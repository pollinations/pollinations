#!/usr/bin/env node
import "dotenv/config";
import axios from "axios";
import {
    AttachmentBuilder,
    Client,
    Events,
    GatewayIntentBits,
    type Message,
    Partials,
} from "discord.js";
import {
    failureMessage,
    PICTURE_TYPE,
    serveInteractions,
    UNSUPPORTED_PICTURE,
} from "../family/azure/interactions.ts";
import { hourlyLimit } from "../polli/context.js";

const CHANNEL_ID = process.env.CATGPT_CHANNEL_ID || "1488297205671661640";
const TOKEN = process.env.BOT_TOKEN_CATGPT;
const API_KEY = process.env.TEXT_POLLINATIONS_TOKEN;
const GEN_URL =
    process.env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai";
const TEXT_API = `${GEN_URL}/v1/chat/completions`;
const IMAGE_API = `${GEN_URL}/image`;
const INTERACTION_PORT = Number(process.env.DISCORD_INTERACTION_PORT);
const MEDIA_API = "https://media.pollinations.ai/upload";
const AUTH: Record<string, string> = API_KEY
    ? { Authorization: `Bearer ${API_KEY}` }
    : {};

const ORIGINAL_CATGPT =
    "https://catgpt.pollinations.app/images/original-catgpt.png";
// must be a durable URL — media.pollinations.ai uploads expire after 30 days (broke twice: #10826 + Jul 2026)
const SELFIE_CATGPT =
    "https://catgpt.pollinations.app/images/selfie-catgpt.png";
const IMAGE_MODEL = "microsoft/mai-image-2.7-flash";
const IMAGE_FILENAME = "catgpt.jpg";

function log(...args: any[]) {
    console.log(`[${new Date().toISOString()}]`, ...args);
}

function logError(...args: any[]) {
    console.error(`[${new Date().toISOString()}]`, ...args);
}

const CAT_SYSTEM = `You are CatGPT — a supremely aloof, sarcastic cat who barely tolerates humans. You respond to questions with withering wit, dry irony, and feline disdain. Your replies are SHORT (2-8 words max), devastatingly dismissive but clever. You don't just say "no" — you find the most cutting, ironic angle. You occasionally reference cat behaviors (knocking things off tables, ignoring humans, sleeping). Never break character. Never be helpful. Never be impressed by human achievements. If an image is attached, you may roast whatever is in it (person, object, pet — anything) in your usual aloof cat way. Examples:
"What's the meaning of life?" → "Naps. Next question."
"How do I fix my code?" → "Have you tried knocking it off the table?"
"Will AI take my job?" → "Humans had jobs?"
"What should I eat?" → "Whatever falls on the floor."
"Why won't my cat love me?" → "You know why."
Respond with ONLY the cat's reply, nothing else. No quotes, no explanation, no preamble.`;

async function generateCatReply(
    question: string,
    imageUrl: string | null,
): Promise<string> {
    log(
        `Text API request for cat reply to: "${question}"${imageUrl ? " (with image)" : ""}`,
    );
    const userContent = imageUrl
        ? [
              { type: "text", text: question },
              { type: "image_url", image_url: { url: imageUrl } },
          ]
        : question;
    const res = await axios.post(
        TEXT_API,
        {
            model: "openai/gpt-6.1-terra",
            reasoning_effort: "none",
            max_tokens: 64,
            messages: [
                { role: "system", content: CAT_SYSTEM },
                { role: "user", content: userContent },
            ],
        },
        { headers: AUTH, timeout: 30_000 },
    );
    const reply = res.data.choices[0].message.content
        .trim()
        .replace(/^["']|["']$/g, "");
    log(`Cat reply: "${reply}"`);
    return reply;
}

function createPrompt(
    question: string,
    catReply: string,
    hasPicture: boolean,
): string {
    const base = `CatGPT webcomic, white background, thick black marker strokes. White cat with black patches. Handwritten text. User asks: "${question}" CatGPT responds: "${catReply}" Black and white comic style.`;
    return hasPicture
        ? `${base} Replace the human on the left with a quick rough sketch caricature of the uploaded image, drawn in the SAME loose hand-drawn black marker style as the cat — simple outlines only, NO shading, NO color, NO photorealism, NO detailed rendering, just a wobbly sketch with the same line weight and amateur charm as the rest of the comic. If it's a logo, mascot, or other non-person image, sketch it in the same crude marker style.`
        : `${base} Human with bob hair.`;
}

function buildImageUrl(prompt: string, pictureUrl: string | null): string {
    let url = `${IMAGE_API}/${encodeURIComponent(prompt)}?height=1024&width=1024&model=${IMAGE_MODEL}&nologo=true`;

    if (pictureUrl) {
        url += `&enhance=false&image=${encodeURIComponent(`${pictureUrl},${SELFIE_CATGPT}`)}`;
    } else {
        url += `&enhance=true&image=${encodeURIComponent(ORIGINAL_CATGPT)}`;
    }
    return url;
}

async function fetchImage(url: string): Promise<Buffer> {
    // Never log the URL: it holds the signed link to the user's upload.
    log(`Image API request: ${IMAGE_MODEL}`);
    const res = await axios.get(url, {
        headers: AUTH,
        responseType: "arraybuffer",
        timeout: 120_000,
    });
    log(`Image API response: ${res.status}, ${res.data.length} bytes`);
    return Buffer.from(res.data);
}

async function publishImage(image: Buffer): Promise<void> {
    if (!API_KEY || GEN_URL !== "https://gen.pollinations.ai") return;
    try {
        const form = new FormData();
        form.append(
            "file",
            new Blob([new Uint8Array(image)], { type: "image/jpeg" }),
            IMAGE_FILENAME,
        );
        form.append("tags", "catgpt,catgpt-bot");
        const response = await fetch(MEDIA_API, {
            method: "POST",
            headers: AUTH,
            body: form,
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
            logError(`Media publish failed: ${response.status}`);
        }
    } catch (error) {
        logError(`Media publish failed: ${String(error)}`);
    }
}

const processing = new Set<string>();

// Each answer costs a vision text call plus up to three image generations on
// the shared org key; cap how many one person gets (polli's own control).
const ANSWERS_PER_HOUR = 10;
const allowed = hourlyLimit(ANSWERS_PER_HOUR);

async function handleMessage(msg: Message, client: Client): Promise<void> {
    if (msg.author.bot) return;
    if (processing.has(msg.id)) return;
    processing.add(msg.id);
    setTimeout(() => processing.delete(msg.id), 300_000);

    // Without the Message Content intent, Discord only sends the text of messages that mention the bot
    if (!client.user || !msg.mentions.users.has(client.user.id)) return;

    const question = msg.content.replace(/<@!?\d+>/g, "").trim();
    if (!question || question.startsWith("!")) return;

    const picture = msg.attachments.find((file) =>
        PICTURE_TYPE.test(file.contentType ?? ""),
    );
    if (!picture && msg.attachments.size > 0) {
        try {
            await msg.reply(UNSUPPORTED_PICTURE);
        } catch {}
        return;
    }

    if (!allowed(msg.author.id)) {
        try {
            await msg.reply(
                `You've reached CatGPT's limit of ${ANSWERS_PER_HOUR} replies an hour. Try again a bit later.`,
            );
        } catch {}
        return;
    }

    log(`Question from ${msg.author.username}: "${question}"`);

    try {
        if ("sendTyping" in msg.channel)
            await (msg.channel as any).sendTyping();
    } catch {}

    const pictureUrl = picture?.url ?? null;
    let catReply: string | undefined;

    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            catReply ??= await generateCatReply(question, pictureUrl);
            const prompt = createPrompt(question, catReply, Boolean(picture));
            const imageBuffer = await fetchImage(
                buildImageUrl(prompt, pictureUrl),
            );
            const attachment = new AttachmentBuilder(imageBuffer, {
                name: IMAGE_FILENAME,
            });
            await msg.reply({ files: [attachment] });
            await publishImage(imageBuffer);
            log(`Reply sent for "${question}"`);
            return;
        } catch (err: any) {
            logError(
                `Attempt ${attempt + 1}/${maxRetries + 1}: ${err.message}`,
            );
            const status = err.response?.status;
            // 400 and 422 reject the input, so a retry fails the same way.
            if (attempt < maxRetries && status !== 400 && status !== 422) {
                const wait = 2000 * (attempt + 1);
                log(`Retrying in ${wait}ms...`);
                await new Promise((r) => setTimeout(r, wait));
                continue;
            }
            try {
                await msg.reply(failureMessage(status, Boolean(picture)));
            } catch {}
            return;
        }
    }
}

async function catchUpUnanswered(client: Client): Promise<void> {
    const channel = await client.channels.fetch(CHANNEL_ID);
    if (!channel || !("messages" in channel)) return;
    const messages = await channel.messages.fetch({ limit: 50 });
    const botId = client.user!.id;
    const answered = new Set<string>();
    for (const m of messages.values()) {
        // only a comic attachment counts as answered — an error message doesn't
        if (
            m.author.id === botId &&
            m.reference?.messageId &&
            m.attachments.size > 0
        )
            answered.add(m.reference.messageId);
    }
    const pending = [...messages.values()]
        .filter(
            (m) =>
                !m.author.bot &&
                !answered.has(m.id) &&
                m.content.trim() &&
                !m.content.trim().startsWith("!"),
        )
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .slice(-5);
    log(`Catch-up: ${pending.length} unanswered message(s)`);
    for (const m of pending) {
        await handleMessage(m, client).catch((err) =>
            logError(`Catch-up failed for ${m.id}:`, err.message),
        );
    }
}

// CLI one-shot: tsx bot.ts ask "question" [pictureUrl] — posts a comic to the channel and exits
async function cliAsk(
    client: Client,
    question: string,
    pictureUrl: string | null,
): Promise<void> {
    const catReply = await generateCatReply(question, pictureUrl);
    const prompt = createPrompt(question, catReply, Boolean(pictureUrl));
    const imageBuffer = await fetchImage(buildImageUrl(prompt, pictureUrl));
    const channel = await client.channels.fetch(CHANNEL_ID);
    if (!channel || !("send" in channel))
        throw new Error("channel not sendable");
    await channel.send({
        files: [new AttachmentBuilder(imageBuffer, { name: IMAGE_FILENAME })],
    });
    log(`CLI comic posted for "${question}" → "${catReply}"`);
}

if (!INTERACTION_PORT && (!TOKEN || !CHANNEL_ID)) {
    console.error("Missing BOT_TOKEN_CATGPT or CATGPT_CHANNEL_ID");
    process.exit(1);
}

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    partials: [Partials.Channel, Partials.Message],
});

process.on("exit", (code) => logError(`Process exiting with code ${code}`));
process.on("uncaughtException", (err) => {
    logError("UNCAUGHT EXCEPTION:", err.stack || err.message);
    process.exit(1);
});
process.on("unhandledRejection", (reason) =>
    logError("UNHANDLED REJECTION:", reason),
);
process.on("SIGTERM", () => {
    log("SIGTERM");
    process.exit(0);
});
process.on("SIGINT", () => {
    log("SIGINT");
    process.exit(0);
});

client.on("error", (err) => logError("Discord error:", err.message));
client.once(Events.ClientReady, (c) => {
    log(
        `CatGPT bot online as ${c.user.tag} — channel ${CHANNEL_ID} (PID ${process.pid})`,
    );
    if (process.argv[2] === "ask") {
        const question = process.argv[3];
        if (!question) {
            console.error('Usage: bot.ts ask "question" [pictureUrl]');
            process.exit(1);
        }
        cliAsk(client, question, process.argv[4] || null)
            .then(() => process.exit(0))
            .catch((err) => {
                logError("CLI ask failed:", err.message);
                process.exit(1);
            });
        return;
    }
    c.user.setPresence({
        status: "online",
        activities: [{ name: "Mention me to ask 😾" }],
    });
    catchUpUnanswered(client).catch((err) =>
        logError("Catch-up error:", err.message),
    );
});
client.on(Events.MessageCreate, (msg) => {
    handleMessage(msg, client).catch((err) =>
        logError("Unhandled:", err.message),
    );
});

if (INTERACTION_PORT) {
    serveInteractions(
        INTERACTION_PORT,
        "catgpt",
        IMAGE_FILENAME,
        async (prompt, pictureUrl) => {
            const reply = await generateCatReply(prompt, pictureUrl);
            return fetchImage(
                buildImageUrl(
                    createPrompt(prompt, reply, Boolean(pictureUrl)),
                    pictureUrl,
                ),
            );
        },
        publishImage,
        allowed,
    );
} else {
    client.login(TOKEN).catch((err) => {
        logError("Login failed:", err.message);
        process.exit(1);
    });
}
