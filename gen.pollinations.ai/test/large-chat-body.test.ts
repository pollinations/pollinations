import { env, SELF } from "cloudflare:test";
import { createHash } from "node:crypto";
import { inputIdKey, storedInputId } from "@shared/stored-input.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { describe, expect, it, vi } from "vitest";
import { readLargeChatBody } from "../src/middleware/large-chat-body.ts";

// The id the chat offload gives an input stored without an app key.
function chatInputId(
    userId: string,
    contentType: string,
    bytes: Uint8Array,
): string {
    return storedInputId(
        inputIdKey(env.BETTER_AUTH_SECRET, userId, null),
        contentType,
        createHash("sha256").update(bytes).digest("hex"),
    );
}

describe("large chat bodies", () => {
    it("offloads URL-shaped media without changing other fields", async () => {
        const image = "data:image/png;base64,AQID";
        const video = "data:video/mp4;base64,BAUG";
        const file = "data:application/pdf;base64,BwgJ";
        const input = {
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "image_url", image_url: { url: image } },
                        { type: "video_url", video_url: { url: video } },
                        { type: "file", file: { file_url: file } },
                        {
                            type: "file",
                            file: {
                                file_data: "BAUG",
                                mime_type: "application/pdf",
                            },
                        },
                        {
                            type: "input_audio",
                            input_audio: { data: "AQID", format: "mp3" },
                        },
                        { type: "text", text: image },
                    ],
                },
            ],
        };
        const uploaded: string[] = [];
        const body = await readLargeChatBody(
            new Blob([JSON.stringify(input)]).stream(),
            async (dataUrl) => {
                uploaded.push(dataUrl);
                return `https://media.pollinations.ai/${uploaded.length}`;
            },
        );
        const parts = JSON.parse(body).messages[0].content;
        expect(uploaded).toEqual([image, video, file]);
        expect(parts[0].image_url.url).toBe("https://media.pollinations.ai/1");
        expect(parts[1].video_url.url).toBe("https://media.pollinations.ai/2");
        expect(parts[2].file.file_url).toBe("https://media.pollinations.ai/3");
        expect(parts.slice(3)).toEqual(input.messages[0].content.slice(3));
    });

    it("names the limit for text beyond the offloadable media", async () => {
        const body = JSON.stringify({
            messages: [{ role: "user", content: "x".repeat(37 * 1024 * 1024) }],
        });
        await expect(
            readLargeChatBody(new Blob([body]).stream(), async () => ""),
        ).rejects.toThrow(
            "Request body exceeds the 36 MiB limit, excluding offloaded media",
        );
    });

    it("counts the compact body limit in UTF-8 bytes", async () => {
        // The image takes the request over 16 MiB; the text is
        // 10M UTF-16 code units, but 20 MB on the wire.
        const url = `data:image/png;base64,${"A".repeat(14 * 1024 * 1024)}`;
        const body = JSON.stringify({
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "image_url", image_url: { url } },
                        { type: "text", text: "😀".repeat(5_000_000) },
                    ],
                },
            ],
        });
        await expect(
            readLargeChatBody(new Blob([body]).stream(), async () => ""),
        ).rejects.toThrow(
            "Request body exceeds the 16 MiB limit after media offload",
        );
    });

    it("offloads images from a 96 MiB JSON stream without changing messages", async () => {
        let index = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (index === 0) {
                    controller.enqueue(
                        new TextEncoder().encode(
                            '{"model":"openai/gpt-5-nano","messages":[{"role":"user","content":[',
                        ),
                    );
                }
                if (index < 24) {
                    const bytes = new Uint8Array(3 * 1024 * 1024);
                    for (
                        let offset = 0;
                        offset < bytes.length;
                        offset += 65536
                    ) {
                        crypto.getRandomValues(
                            bytes.subarray(offset, offset + 65536),
                        );
                    }
                    const base64 = Buffer.from(bytes).toString("base64");
                    controller.enqueue(
                        new TextEncoder().encode(
                            `${index ? "," : ""}{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,${base64}"}}`,
                        ),
                    );
                    index++;
                    return;
                }
                controller.enqueue(new TextEncoder().encode("]}]}"));
                controller.close();
            },
        });

        let uploads = 0;
        const body = await readLargeChatBody(stream, async (dataUrl) => {
            const bytes = Buffer.from(dataUrl.split(",")[1], "base64");
            const result = await env.MEDIA.upload(new Blob([bytes]).stream(), {
                contentType: "image/jpeg",
                size: bytes.byteLength,
            });
            uploads++;
            return result.url;
        });

        const parsed = JSON.parse(body);
        expect(uploads).toBe(24);
        expect(parsed.messages[0].content).toHaveLength(24);
        const lastUrl = parsed.messages[0].content[23].image_url.url;
        expect(lastUrl).toMatch(
            /^https:\/\/media\.pollinations\.ai\/[a-f0-9-]{36}$/,
        );
        const stored = await env.MEDIA.get(new URL(lastUrl).pathname.slice(1));
        expect(stored?.status).toBe(200);
        expect((await stored?.arrayBuffer())?.byteLength).toBe(3 * 1024 * 1024);
        expect(body.length).toBeLessThan(4096);
    });
});

describe("large chat route", () => {
    it("forwards over 32 MiB of PDF file_data as URLs to OpenRouter", async () => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const bytes = Buffer.alloc(14 * 1024 * 1024);
        bytes.write("%PDF-1.4\n");
        const base64 = bytes.toString("base64");
        const body = JSON.stringify({
            model: "thinkingmachines/inkling-small",
            messages: [
                {
                    role: "user",
                    content: Array.from({ length: 2 }, (_, index) => ({
                        type: "file",
                        file: {
                            file_data: index
                                ? `data:application/pdf;base64,${base64}`
                                : base64,
                            ...(index ? {} : { mime_type: "application/pdf" }),
                            file_name: `${index}.pdf`,
                        },
                    })),
                },
            ],
        });
        expect(body.length).toBeGreaterThan(32 * 1024 * 1024);
        let forwarded: unknown;
        const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                if (
                    String(url).includes(
                        "openrouter.ai/api/v1/chat/completions",
                    )
                ) {
                    forwarded = JSON.parse(String(init?.body));
                    return Response.json(
                        { error: { message: "provider test stop" } },
                        { status: 400 },
                    );
                }
                const host = new URL(String(url)).hostname;
                if (host === "localhost" || host.endsWith(".tinybird.co")) {
                    return Response.json({});
                }
                throw new Error("Unexpected outbound fetch");
            });
        try {
            const response = await SELF.fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body,
                }),
            );
            expect(response.status).toBeGreaterThanOrEqual(400);
            await response.arrayBuffer();
        } finally {
            fetch.mockRestore();
        }
        const id = chatInputId(userId, "application/pdf", bytes);
        expect(await env.MEDIA.has(id)).toBe(true);
        const forwardedParts = (
            forwarded as {
                messages: { content: { file: Record<string, unknown> }[] }[];
            }
        ).messages[0].content;
        expect(forwardedParts).toHaveLength(2);
        for (const part of forwardedParts) {
            expect(part.file.file_data).toBeUndefined();
            expect(part.file.file_url).toBe(
                `https://media.pollinations.ai/${id}`,
            );
        }
    });

    it("rejects over 32 MiB of inline audio before any provider call", async () => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const bytes = Buffer.alloc(14 * 1024 * 1024);
        bytes.write("OggS");
        const base64 = bytes.toString("base64");
        const body = JSON.stringify({
            model: "thinkingmachines/inkling-small",
            messages: [
                {
                    role: "user",
                    content: Array.from({ length: 2 }, () => ({
                        type: "input_audio",
                        input_audio: { data: base64, format: "opus" },
                    })),
                },
            ],
        });
        expect(body.length).toBeGreaterThan(32 * 1024 * 1024);
        const fetch = vi.spyOn(globalThis, "fetch");
        try {
            const response = await SELF.fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body,
                }),
            );
            expect(response.status).toBe(413);
            await response.arrayBuffer();
            expect(
                fetch.mock.calls.some(([url]) =>
                    String(url).includes("/chat/completions"),
                ),
            ).toBe(false);
        } finally {
            fetch.mockRestore();
        }
        const id = chatInputId(userId, "audio/ogg", bytes);
        expect(await env.MEDIA.has(id)).toBe(false);
    });

    it("accepts a 48 MiB mixed-media request through the real media service", async () => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const imageBytes = new Uint8Array(3 * 1024 * 1024);
        for (let offset = 0; offset < imageBytes.length; offset += 65536) {
            crypto.getRandomValues(imageBytes.subarray(offset, offset + 65536));
        }
        const base64 = Buffer.from(imageBytes).toString("base64");
        const content = Array.from({ length: 4 }, () => [
            {
                type: "image_url",
                image_url: { url: `data:image/jpeg;base64,${base64}` },
            },
            {
                type: "video_url",
                video_url: { url: `data:video/mp4;base64,${base64}` },
            },
            {
                type: "file",
                file: { file_url: `data:application/pdf;base64,${base64}` },
            },
        ]).flat();
        const body = JSON.stringify({
            model: "not-a-model",
            messages: [{ role: "user", content }],
        });
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("not-a-model");
        for (const contentType of [
            "image/jpeg",
            "video/mp4",
            "application/pdf",
        ]) {
            const id = chatInputId(userId, contentType, imageBytes);
            expect(await env.MEDIA.has(id)).toBe(true);
        }
    });

    it("offloads the image from a 20 MiB chat body", async () => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const imageBytes = Buffer.alloc(14 * 1024 * 1024, 1);
        const body = JSON.stringify({
            model: "not-a-model",
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:image/jpeg;base64,${imageBytes.toString("base64")}`,
                            },
                        },
                        { type: "text", text: "x".repeat(1024 * 1024) },
                    ],
                },
            ],
        });
        expect(body.length).toBeGreaterThan(19 * 1024 * 1024);
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("not-a-model");
        const id = chatInputId(userId, "image/jpeg", imageBytes);
        expect(await env.MEDIA.has(id)).toBe(true);
    });

    it("refuses one inline image over 20 MiB with a way to send it", async () => {
        const { key } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:image/png;base64,${"A".repeat(21 * 1024 * 1024)}`,
                            },
                        },
                    ],
                },
            ],
        });
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(413);
        expect(await response.text()).toContain("polli upload");
    });

    it("rejects a key with no allowed models before reading the body", async () => {
        const { key } = await createTestApiKey({
            user: { packBalance: 100 },
            allowedModels: [],
        });
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "x".repeat(17 * 1024 * 1024) }],
        });
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message: expect.stringContaining("does not allow any models"),
            },
        });
    });

    it("rejects a key with no budget left", async () => {
        const { key } = await createTestApiKey({
            user: { packBalance: 100 },
            pollenBudget: 0,
        });
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "x".repeat(17 * 1024 * 1024) }],
        });
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(402);
        await expect(response.json()).resolves.toMatchObject({
            error: { message: expect.stringContaining("no budget left") },
        });
    });

    it("rejects a zero-balance account before offloading media", async () => {
        const { key } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "x".repeat(17 * 1024 * 1024) }],
        });
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(402);
        await expect(response.json()).resolves.toMatchObject({
            error: { message: expect.stringContaining("No spendable balance") },
        });
    });

    it("rejects a disallowed file MIME type before storing it", async () => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const bytes = Buffer.alloc(14 * 1024 * 1024, 1);
        const body = JSON.stringify({
            model: "thinkingmachines/inkling-small",
            messages: [
                {
                    role: "user",
                    content: Array.from({ length: 2 }, () => ({
                        type: "file",
                        file: {
                            file_url: `data:application/octet-stream;base64,${bytes.toString("base64")}`,
                        },
                    })),
                },
            ],
        });
        expect(body.length).toBeGreaterThan(32 * 1024 * 1024);
        const response = await SELF.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            }),
        );
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: { message: expect.stringContaining("Invalid inline media") },
        });
        const id = chatInputId(userId, "application/octet-stream", bytes);
        expect(await env.MEDIA.has(id)).toBe(false);
    });

    it("rejects 17 MiB of text with 413 before any provider call", async () => {
        const { key } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "x".repeat(17 * 1024 * 1024) }],
        });
        const fetch = vi.spyOn(globalThis, "fetch");
        try {
            const response = await SELF.fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body,
                }),
            );
            expect(response.status).toBe(413);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    message: expect.stringContaining(
                        "Request body exceeds the 16 MiB limit after media offload.",
                    ),
                },
            });
            expect(
                fetch.mock.calls.some(([url]) =>
                    String(url).includes("/chat/completions"),
                ),
            ).toBe(false);
        } finally {
            fetch.mockRestore();
        }
    });
});
