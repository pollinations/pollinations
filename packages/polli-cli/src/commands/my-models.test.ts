import { afterEach, describe, expect, it, vi } from "vitest";
import { BASE_URL, setKeyOverride } from "../lib/config.js";
import { setOutputMode } from "../lib/output.js";
import { modelBody, myModelsCommand } from "./my-models.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

const queued = {
    effectiveAt: "2026-10-06T12:00:00.000Z",
    visibility: "public",
    paidOnly: false,
    imagePricing: "request",
    completionTextPrice: 0,
    promptTextPrice: 0.000001,
};

async function runList(pending: unknown) {
    setKeyOverride("sk_test");
    const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
    const model = {
        id: "model-id",
        modelId: "user/example",
        type: "proxy",
        visibility: "private",
        paidOnly: false,
        imagePricing: "request",
        completionTextPrice: 0.000002,
        promptTextPrice: 0.000001,
        pending,
    };
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ data: [model] })),
    );
    await myModelsCommand.parseAsync(["list"], { from: "user" });
    const text = (spy: typeof stdout) =>
        spy.mock.calls.map(([chunk]) => String(chunk)).join("");
    return { stdout: text(stdout), stderr: text(stderr) };
}

describe("my-models pending changes", () => {
    it("shows queued visibility and price changes with their effective time", async () => {
        const { stdout, stderr } = await runList(queued);
        expect(stdout).toContain("private");
        expect(stderr).toContain(
            "Changes queued for user/example, effective 2026-10-06T12:00:00.000Z: visibility private → public, completionTextPrice 0.000002 → 0",
        );
    });

    it("prints no notice without a pending change", async () => {
        const { stderr } = await runList(null);
        expect(stderr).not.toContain("Changes queued");
    });

    it("keeps the raw pending object in JSON output", async () => {
        setOutputMode("json");
        const { stdout } = await runList(queued);
        expect(JSON.parse(stdout)[0].pending).toEqual(queued);
    });
});

async function runHealth(visibility: "private" | "public", listing?: unknown) {
    setKeyOverride("sk_test");
    const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
    const report = {
        days: [
            { day: "2026-12-09", succeeded: 0, failed: 0 },
            { day: "2026-12-10", succeeded: 3, failed: 1 },
        ],
        failures: [
            {
                status: 502,
                code: "usage_missing",
                host: "api.example.com",
                failures: 1,
                counted: 1,
                fromPollinations: 0,
                fromOwner: 1,
                lastAt: "2026-12-10T08:00:00.000Z",
                message: "Upstream returned no usage",
            },
        ],
        runs: [],
    };
    const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/health")) return Response.json(report);
        if (url.endsWith("/account/my-models"))
            return Response.json({
                data: [
                    { id: "model-id", modelId: "community/me/m", visibility },
                ],
            });
        return Response.json({ id: "community/me/m", health: listing });
    });
    vi.stubGlobal("fetch", fetch);
    await myModelsCommand.parseAsync(["health", "model-id"], { from: "user" });
    const text = (spy: typeof stdout) =>
        spy.mock.calls.map(([chunk]) => String(chunk)).join("");
    return {
        stdout: text(stdout),
        stderr: text(stderr),
        urls: fetch.mock.calls.map(([url]) => url),
    };
}

describe("my-models health", () => {
    it("gives a public model the catalog listing verdict", async () => {
        const { stdout, urls } = await runHealth("public", {
            success_rate: 75,
            requests: 50,
        });
        expect(urls).toContain(`${BASE_URL}/v1/models/community/me/m`);
        expect(stdout).toContain("75.0% success over the last 50 calls");
        expect(stdout).toContain("hidden");
        expect(stdout).toContain("502 · usage_missing · api.example.com");
    });

    it("keeps a model with fewer than 5 calls listed", async () => {
        const { stdout } = await runHealth("public", {
            success_rate: 0,
            requests: 3,
        });
        expect(stdout).toContain("listed");
    });

    it("uses the week's calls for a private model and skips the catalog", async () => {
        const { stdout, urls } = await runHealth("private");
        expect(urls).toHaveLength(2);
        expect(stdout).toContain(
            "75.0% success over 4 calls in 7 days · private, not listed",
        );
    });

    it("explains usage_missing failures", async () => {
        const { stderr } = await runHealth("private");
        expect(stderr).toContain("report `usage` at the end of every answer");
    });
});

describe("modelBody", () => {
    it("builds image model registration fields supported by the API", () => {
        expect(
            modelBody(
                {
                    name: "image-provider",
                    title: "Image Provider",
                    baseUrl: "https://example.com/v1",
                    bearerToken: "upstream-token",
                    modality: "image",
                    imagePricing: "request",
                    inputModalities: "text,image",
                    fallbacks: "owner/backup, owner/secondary",
                    requiredSafety: "sexual,violence",
                    completionImagePrice: "0.01",
                },
                true,
            ),
        ).toEqual({
            name: "image-provider",
            title: "Image Provider",
            baseUrl: "https://example.com/v1",
            bearerToken: "upstream-token",
            modality: "image",
            imagePricing: "request",
            inputModalities: ["text", "image"],
            fallbacks: ["owner/backup", "owner/secondary"],
            requiredSafetyFeatures: ["sexual", "violence"],
            completionImagePrice: 0.01,
        });
    });

    it("declares a text endpoint without SSE only for --no-streaming", () => {
        expect(modelBody({ streaming: false }, false)).toEqual({
            advertised: { streaming: false },
        });
        expect(modelBody({ streaming: true }, false)).toEqual({});
        expect(modelBody({}, false)).toEqual({});
    });

    it("sends the paid-only choice only when the flag is given", () => {
        expect(modelBody({ visibility: "public" }, false)).toEqual({
            visibility: "public",
        });
        expect(modelBody({ paidOnly: true }, false)).toEqual({
            paidOnly: true,
        });
        expect(modelBody({ paidOnly: false }, false)).toEqual({
            paidOnly: false,
        });
    });

    it.each(["responses", "chat_completions"])(
        "registers one exact %s text endpoint without a base URL",
        (api) => {
            const url = "https://example.com/custom-endpoint?version=1";
            expect(
                modelBody(
                    {
                        name: "text-provider",
                        title: "Text Provider",
                        api,
                        url,
                        bearerToken: "upstream-token",
                    },
                    true,
                ),
            ).toEqual({
                name: "text-provider",
                title: "Text Provider",
                api,
                url,
                bearerToken: "upstream-token",
            });
        },
    );

    it("changes the selected API and URL together", () => {
        expect(
            modelBody(
                { api: "responses", url: "https://example.com/v1/responses" },
                false,
            ),
        ).toEqual({
            api: "responses",
            url: "https://example.com/v1/responses",
        });
    });

    it("maps required safety features and clears them with none", () => {
        expect(
            modelBody(
                { requiredSafety: "privacy, sexual,violence,shield" },
                false,
            ),
        ).toEqual({
            requiredSafetyFeatures: ["privacy", "sexual", "violence", "shield"],
        });
        expect(modelBody({ requiredSafety: "none" }, false)).toEqual({
            requiredSafetyFeatures: [],
        });
    });

    it("keeps modality out of updates while allowing image pricing changes", () => {
        expect(
            modelBody(
                {
                    imagePricing: "tokens",
                    promptImagePrice: "0.000001",
                    completionImagePrice: "0.02",
                    modality: "image",
                },
                false,
            ),
        ).toEqual({
            imagePricing: "tokens",
            promptImagePrice: 0.000001,
            completionImagePrice: 0.02,
        });
    });

    it("supports transcription model registration", () => {
        expect(
            modelBody(
                {
                    name: "speech-provider",
                    title: "Speech Provider",
                    baseUrl: "https://example.com/v1",
                    bearerToken: "upstream-token",
                    modality: "transcription",
                },
                true,
            ),
        ).toMatchObject({ modality: "transcription" });
    });

    it("supports speech model registration", () => {
        expect(
            modelBody(
                {
                    name: "tts-provider",
                    title: "TTS Provider",
                    baseUrl: "https://example.com/v1",
                    bearerToken: "upstream-token",
                    modality: "speech",
                    completionAudioPrice: "0.00003",
                },
                true,
            ),
        ).toMatchObject({ modality: "speech", completionAudioPrice: 0.00003 });
    });

    it("supports per-second video model registration", () => {
        expect(
            modelBody(
                {
                    name: "video-provider",
                    title: "Video Provider",
                    baseUrl: "https://example.com/v1",
                    bearerToken: "upstream-token",
                    modality: "video",
                    completionVideoPrice: "0.08",
                },
                true,
            ),
        ).toMatchObject({
            modality: "video",
            completionVideoPrice: 0.08,
        });
    });

    it("supports embedding model registration", () => {
        expect(
            modelBody(
                {
                    name: "embedding-provider",
                    title: "Embedding Provider",
                    baseUrl: "https://example.com/v1",
                    bearerToken: "upstream-token",
                    modality: "embedding",
                    promptTextPrice: "0.000001",
                },
                true,
            ),
        ).toMatchObject({
            modality: "embedding",
            promptTextPrice: 0.000001,
        });
    });
});

describe("my-models price flag validation", () => {
    const createArgs = [
        "create",
        "--name",
        "price-test",
        "--title",
        "Price Test",
        "--api",
        "chat_completions",
        "--url",
        "https://example.test/v1/chat/completions",
        "--bearer-token",
        "upstream-token",
    ];

    function prepareCreate() {
        setKeyOverride("sk_test");
        vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
            Response.json({}),
        );
        vi.stubGlobal("fetch", fetch);
        return { fetch };
    }

    it.each(["", " "])(
        "rejects a blank --prompt-text-price %j instead of silently publishing a $0 price",
        async (value) => {
            const { fetch } = prepareCreate();
            await expect(
                myModelsCommand.parseAsync(
                    [...createArgs, "--prompt-text-price", value],
                    { from: "user" },
                ),
            ).rejects.toThrow();
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it.each(["-1", "abc"])(
        "rejects an invalid --prompt-text-price %j",
        async (value) => {
            const { fetch } = prepareCreate();
            await expect(
                myModelsCommand.parseAsync(
                    [...createArgs, "--prompt-text-price", value],
                    { from: "user" },
                ),
            ).rejects.toThrow();
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("still sends a valid price through to the API", async () => {
        const { fetch } = prepareCreate();
        await myModelsCommand.parseAsync(
            [...createArgs, "--prompt-text-price", "0.5"],
            { from: "user" },
        );
        expect(fetch).toHaveBeenCalledOnce();
    });
});
