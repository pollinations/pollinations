import { createServer } from "node:http";

type Command = {
    id: string;
    application_id: string;
    token: string;
    data?: {
        name?: string;
        options?: { name: string; value: unknown }[];
        resolved?: {
            attachments?: Record<
                string,
                { url: string; content_type?: string }
            >;
        };
    };
    member?: { user?: DiscordUser };
    user?: DiscordUser;
};

type DiscordUser = { id: string };

// The file types CatGPT's image model reads.
export const PICTURE_TYPE = /^image\/(jpeg|png)\b/;
export const UNSUPPORTED_PICTURE = "I can only read JPEG and PNG pictures.";

export function failureMessage(
    status: number | undefined,
    hasPicture: boolean,
): string {
    if (status === 422)
        return "The image safety filter blocked this one. Try something else.";
    if (status === 400 && hasPicture)
        return "I couldn't read that picture. Try another one.";
    return "Generation failed. Please try again.";
}

export function serveInteractions(
    port: number,
    command: string,
    filename: string,
    generate: (prompt: string, pictureUrl: string | null) => Promise<Buffer>,
    publish: (image: Buffer) => Promise<void>,
    allowed: (userId: string) => boolean,
) {
    const processed = new Set<string>();
    const server = createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/") {
            res.writeHead(404).end();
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
            !/^[a-zA-Z0-9_.-]{1,512}$/.test(interaction.token)
        ) {
            res.writeHead(400).end();
            return;
        }
        res.writeHead(202).end();
        if (processed.has(interaction.id)) return;
        processed.add(interaction.id);
        setTimeout(() => processed.delete(interaction.id), 15 * 60_000).unref();
        const author = interaction.member?.user ?? interaction.user;
        const pictureId = interaction.data.options?.find(
            (option) => option.name === "image",
        )?.value;
        const picture =
            interaction.data.resolved?.attachments?.[String(pictureId)];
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
        if (picture && !PICTURE_TYPE.test(picture.content_type ?? "")) {
            await say(UNSUPPORTED_PICTURE);
            return;
        }
        // The same per-user hourly cap as mentions: each command spends the
        // shared org key.
        if (!allowed(author?.id ?? "")) {
            await say(
                "You've reached the limit of answers an hour. Try again a bit later.",
            );
            return;
        }
        try {
            const image = await generate(prompt.trim(), picture?.url ?? null);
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
        } catch (error: any) {
            await say(failureMessage(error.response?.status, Boolean(picture)));
            console.error(
                `Discord command ${command} failed: ${error.message}`,
            );
        }
    });
    server.listen(port, "0.0.0.0");
}
