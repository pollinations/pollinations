import { afterEach, expect, it, vi } from "vitest";
import { setOutputMode } from "../lib/output.js";
import { modelsCommand } from "./models.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setOutputMode("human");
});

it("passes filters to /models and matches --type on category", async () => {
    // gpt-audio outputs audio but is a text model.
    const gptAudio = {
        name: "openai/gpt-audio-mini",
        category: "text",
        output_modalities: ["audio", "text"],
    };
    const fetch = vi
        .fn()
        .mockResolvedValue(
            Response.json([{ name: "flux", category: "image" }, gptAudio]),
        );
    vi.stubGlobal("fetch", fetch);
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("json");

    await modelsCommand.parseAsync(
        [
            "audio",
            "--source",
            "official",
            "--reliability",
            "all",
            "--type",
            "text",
        ],
        { from: "user" },
    );

    expect(String(fetch.mock.calls[0][0])).toMatch(
        /\/models\?query=audio&source=official&reliability=all$/,
    );
    expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual([gptAudio]);
});

it("filters stats by the searchable catalog and model category", async () => {
    const rows = [
        {
            model: "video-model",
            event_type: "generate.image",
            total_requests: 10,
            is_rollup: true,
        },
        {
            model: "image-model",
            event_type: "generate.image",
            total_requests: 10,
            is_rollup: true,
        },
    ];
    const fetch = vi.fn(async (url: string) =>
        String(url).includes("/models/status")
            ? Response.json({ data: rows })
            : Response.json([{ name: "video-model", category: "video" }]),
    );
    vi.stubGlobal("fetch", fetch);
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("json");
    await modelsCommand.parseAsync(
        ["waterfall", "--stats", "--type", "video", "--source", "official"],
        { from: "user" },
    );
    expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual([rows[0]]);
    // Stats lookups include models that fail health checks by default.
    expect(fetch.mock.calls.map(([url]) => String(url))).toContainEqual(
        expect.stringMatching(
            /\/models\?query=waterfall&source=official&reliability=all$/,
        ),
    );
});

it("labels video model health rows as video, not their image event type", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            String(url).includes("/models/status")
                ? Response.json({
                      data: [
                          {
                              model: "example-video-model",
                              event_type: "generate.image",
                              total_requests: 10,
                              is_rollup: 1,
                          },
                      ],
                  })
                : Response.json([
                      { name: "example-video-model", category: "video" },
                  ]),
        ),
    );
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("human");
    await modelsCommand.parseAsync(["--stats", "--type", "video"], {
        from: "user",
    });
    expect(write.mock.calls.flat().join("")).toMatch(
        /example-video-model\s+video\s+10/,
    );
});

it("--quest-credit leaves out paid-only models and combines with --type", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
            Response.json([
                { name: "free-image", category: "image" },
                { name: "paid-image", category: "image", paid_only: true },
                { name: "free-text", category: "text" },
            ]),
        ),
    );
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("json");

    await modelsCommand.parseAsync(["--quest-credit", "--type", "image"], {
        from: "user",
    });

    expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual([
        { name: "free-image", category: "image" },
    ]);
});

it("shows single-request models in stats, leaves out zero-request rows", async () => {
    const rows = [
        {
            model: "zero-request",
            event_type: "generate.text",
            total_requests: 0,
            is_rollup: true,
        },
        {
            model: "one-request",
            event_type: "generate.text",
            total_requests: 1,
            is_rollup: true,
        },
    ];
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json({ data: rows })),
    );
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("json");
    await modelsCommand.parseAsync(["--stats", "--type", "all"], {
        from: "user",
    });
    expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual([rows[1]]);
});
