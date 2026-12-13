import { describe, expect, it } from "vitest";
import { mediaToVercelFiles } from "../../../src/text/transforms/mediaToVercelFiles.js";

/** Regression: user-supplied audio_url/video_url URLs must pass the platform
 * URL policy (validateUserMediaUrl) before being handed to provider-fetched
 * fields (Vercel file_data). The image route inlines images precisely to
 * avoid providers fetching arbitrary user URLs; audio/video must match. */

describe("mediaToVercelFiles URL policy", () => {
    it("forwards a policy-clean media URL as a file part", async () => {
        const { messages } = await mediaToVercelFiles(
            [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Watch this." },
                        {
                            type: "video_url",
                            video_url: {
                                url: "https://cdn.example.com/clip.mp4",
                            },
                        },
                    ] as never,
                },
            ],
            {},
        );
        const content = messages[0].content as Array<Record<string, unknown>>;
        expect(content[1]).toEqual({
            type: "file",
            file: {
                file_data: "https://cdn.example.com/clip.mp4",
                filename: "video.mp4",
            },
        });
    });

    it("rejects a literal-IP metadata-host video_url (SSRF-by-proxy)", async () => {
        const { messages } = await mediaToVercelFiles(
            [
                {
                    role: "user",
                    content: [
                        {
                            type: "video_url",
                            video_url: {
                                url: "http://169.254.169.254/latest/meta-data/",
                            },
                        },
                    ] as never,
                },
            ],
            {},
        );
        const content = messages[0].content as Array<Record<string, unknown>>;
        expect(content[0]).toEqual({
            type: "text",
            text: expect.stringContaining("rejected") as string,
        } as never);
        expect(
            JSON.stringify(content),
        ).not.toContain("169.254.169.254");
    });

    it("rejects a localhost audio_url", async () => {
        const { messages } = await mediaToVercelFiles(
            [
                {
                    role: "user",
                    content: [
                        {
                            type: "audio_url",
                            audio_url: { url: "https://localhost:8443/secret" },
                        },
                    ] as never,
                },
            ],
            {},
        );
        expect(JSON.stringify(messages)).not.toContain("localhost");
    });

    it("keeps data: URLs and non-media parts untouched", async () => {
        const { messages } = await mediaToVercelFiles(
            [
                {
                    role: "user",
                    content: [
                        {
                            type: "video_url",
                            video_url: { url: "data:video/mp4;base64,AAAA" },
                        },
                        { type: "text", text: "hi" },
                    ] as never,
                },
            ],
            {},
        );
        const content = messages[0].content as Array<Record<string, unknown>>;
        expect(content[1]).toEqual({ type: "text", text: "hi" });
        expect(JSON.stringify(content)).toContain("data:video/mp4");
    });
});
