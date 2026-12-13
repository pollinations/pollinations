import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

type Command = {
    id: string;
    application_id: string;
    token: string;
    data?: { name?: string; options?: { name: string; value: unknown }[] };
    member?: { user?: DiscordUser };
    user?: DiscordUser;
};

type DiscordUser = { id: string; avatar?: string | null };

const MAX_PROCESSED_IDS = 10_000;
const MAX_IN_FLIGHT = 8;

function hasValidSecret(
    headerValue: string | string[] | undefined,
    authHeader: string | string[] | undefined,
    expected: string,
): boolean {
    const raw =
        typeof headerValue === "string"
            ? headerValue
            : typeof authHeader === "string" &&
                authHeader.startsWith("Bearer ")
              ? authHeader.slice(7)
              : "";
    const actualBuf = Buffer.from(raw, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    return (
        actualBuf.length === expectedBuf.length &&
        timingSafeEqual(actualBuf, expectedBuf)
    );
}

export function serveInteractions(
    port: number,
    command: string,
    filename: string,
    generate: (prompt: string, avatarUrl: string | null) => Promise<Buffer>,
    publish: (image: Buffer) => Promise<void>,
    allowed: (userId: string) => boolean,
) {
    const processed = new Set<string>();
    let inFlight = 0;
    const expectedSecret = process.env.DISCORD_INTERACTION_SECRET?.trim() || "";
    const host = process.env.DISCORD_INTERACTION_HOST?.trim() || "127.0.0.1";
    const server = createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/") {
            res.writeHead(404).end();
            return;
        }
        if (
            expectedSecret &&
            !hasValidSecret(
                req.headers["x-interaction-secret"],
                req.headers.authorization,
                expectedSecret,
            )
        ) {
            res.writeHead(401).end();
            return;
        }
        let interaction: Command;
        try {
            const chunks: Buffer[] = [];
            let received = 0;
            for await (const chunk of req) {
                received += chunk.length;
                if (received > 64 * 1024) {
                    res.writeHead(413).end();
                    return;
                }
                chunks.push(chunk);
            }
            interaction = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
            res.writeHead(400).end();
            return;
        }
        const prompt = interaction?.data?.options?.find(
            (option) => option.name === "prompt",
        )?.value;
        if (
            interaction?.data?.name !== command ||
            typeof prompt !== "string" ||
            !prompt.trim() ||
            prompt.length > 1000 ||
            !/^\d{16,22}$/.test(interaction.id) ||
            !/^\d{16,22}$/.test(interaction.application_id) ||
            !/^[a-zA-Z0-9_.-]{1,512}$/.test(interaction.token) ||
            interaction.token === "." ||
            interaction.token === ".."
        ) {
            res.writeHead(400).end();
            return;
        }
        if (processed.has(interaction.id)) {
            res.writeHead(202).end();
            return;
        }
        if (inFlight >= MAX_IN_FLIGHT) {
            res.writeHead(503).end();
            return;
        }
        if (processed.size >= MAX_PROCESSED_IDS) {
            const oldest = processed.values().next().value;
            if (oldest !== undefined) processed.delete(oldest);
        }
        processed.add(interaction.id);
        setTimeout(() => processed.delete(interaction.id), 15 * 60_000).unref();
        inFlight += 1;
        res.writeHead(202).end();
        const author = interaction.member?.user ?? interaction.user;
        const avatarUrl =
            author &&
            /^\d{16,22}$/.test(author.id) &&
            /^[\da-f_]{32,34}$/.test(author.avatar ?? "")
                ? `https://cdn.discordapp.com/avatars/${author.id}/${author.avatar}.png?size=1024`
                : null;
        const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
        const say = async (content: string) => {
            const reply = await fetch(url, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ content }),
                redirect: "error",
                signal: AbortSignal.timeout(5000),
            }).catch(() => null);
            await reply?.body?.cancel().catch(() => {});
        };
        try {
            // The same per-user hourly cap as mentions: each command spends the
            // shared org key.
            if (!allowed(author?.id ?? "")) {
                await say(
                    "You've reached the limit of answers an hour. Try again a bit later.",
                );
                return;
            }
            const image = await generate(prompt.trim(), avatarUrl);
            const form = new FormData();
            form.set(
                "payload_json",
                JSON.stringify({ attachments: [{ id: 0, filename }] }),
            );
            form.append(
                "files[0]",
                new Blob([new Uint8Array(image)], { type: "image/jpeg" }),
                filename,
            );
            const reply = await fetch(url, {
                method: "PATCH",
                body: form,
                redirect: "error",
                signal: AbortSignal.timeout(15000),
            });
            await reply.body?.cancel();
            if (!reply.ok) throw new Error("Discord reply failed");
            await publish(image);
        } catch {
            await say("Generation failed. Please try again.");
            console.error(`Discord command ${command} failed`);
        } finally {
            inFlight -= 1;
        }
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    server.listen(port, host);
    return server;
}
