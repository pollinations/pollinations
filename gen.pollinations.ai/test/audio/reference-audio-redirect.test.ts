import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchReferenceAudio } from "../../src/routes/audio.ts";

describe("fetchReferenceAudio redirect SSRF guard", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it("passes redirect: manual and rejects 3xx redirects to loopback/private targets", async () => {
        const fetchedUrls: string[] = [];
        const fetchMock = vi.fn(
            async (input: URL | string, init?: RequestInit) => {
                fetchedUrls.push(String(input));
                expect(init?.redirect).toBe("manual");
                return new Response(null, {
                    status: 302,
                    headers: { Location: "http://127.0.0.1:1920/internal" },
                });
            },
        );
        vi.stubGlobal("fetch", fetchMock);

        await expect(
            fetchReferenceAudio("https://public.example/ref.mp3"),
        ).rejects.toMatchObject({
            status: 400,
        });
        expect(fetchedUrls).toEqual(["https://public.example/ref.mp3"]);
    });

    it("follows bounded redirects to validated public URLs", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: { Location: "https://cdn.example/clip.mp3" },
                }),
            )
            .mockResolvedValueOnce(
                new Response(new Uint8Array([1, 2, 3, 4]), {
                    status: 200,
                    headers: { "Content-Type": "audio/mpeg" },
                }),
            );
        vi.stubGlobal("fetch", fetchMock);

        const file = await fetchReferenceAudio(
            "https://public.example/ref.mp3",
        );
        expect(file.name).toBe("reference.mp3");
        expect(file.size).toBe(4);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("rejects redirect loops exceeding the hop cap", async () => {
        const fetchMock = vi.fn(
            async () =>
                new Response(null, {
                    status: 302,
                    headers: { Location: "https://public.example/loop.mp3" },
                }),
        );
        vi.stubGlobal("fetch", fetchMock);

        await expect(
            fetchReferenceAudio("https://public.example/start.mp3"),
        ).rejects.toMatchObject({
            status: 400,
        });
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });
});
