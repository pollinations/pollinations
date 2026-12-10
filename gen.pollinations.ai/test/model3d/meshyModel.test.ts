import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAndReturnModel3d } from "../../src/model3d/createAndReturnModel3d.ts";
import { syncModel3dEnvironment } from "../../src/model3d/env.ts";
import { Model3dParamsSchema } from "../../src/model3d/params.ts";

const endpoint = "https://api.meshy.ai/openapi/v2/text-to-3d";
const params = Model3dParamsSchema.parse({ model: "meshy/latest" });
const glb = Buffer.alloc(24);
glb.write("glTF");
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(24, 8);
glb.writeUInt32LE(4, 12);
glb.write("JSON{}  ", 16);

beforeEach(() => syncModel3dEnvironment({ ...env, MESHY_API_KEY: "test_key" }));
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

it("routes text to the one-call Meshy API and bills reported credits", async () => {
    vi.useFakeTimers();
    const download = "https://example.com/chair.glb";
    const fetchMeshy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json({ result: "task-id" }))
        .mockResolvedValueOnce(Response.json({ status: "IN_PROGRESS" }))
        .mockResolvedValueOnce(
            Response.json({
                status: "SUCCEEDED",
                model_urls: { glb: download },
                consumed_credits: 30,
            }),
        )
        .mockResolvedValueOnce(new Response(glb));
    const result = createAndReturnModel3d("A wooden chair", params);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({
        buffer: glb,
        contentType: "model/gltf-binary",
        trackingData: { usage: { completionImageTokens: 1.5 } },
    });
    const [url, request] = fetchMeshy.mock.calls[0];
    expect(url).toBe(endpoint);
    expect(request?.method).toBe("POST");
    expect(new Headers(request?.headers).get("User-Agent")).toMatch(
        /^pollinations\/\d+\.\d+\.\d+/,
    );
    expect(JSON.parse(request?.body as string)).toEqual({
        prompt: "A wooden chair",
        ai_model: "latest",
        should_texture: false,
        target_formats: ["glb"],
    });
    expect(fetchMeshy.mock.calls.map(([url]) => url)).toEqual([
        endpoint,
        `${endpoint}/task-id`,
        `${endpoint}/task-id`,
        download,
    ]);
    expect(fetchMeshy.mock.calls[3][1]).toBeUndefined();
});

it.each([
    [{ status: "FAILED" }, "Meshy did not generate a GLB"],
    [
        {
            status: "SUCCEEDED",
            model_urls: { glb: "https://example.com/chair.glb" },
        },
        "Meshy did not report valid consumed credits",
    ],
])(
    "rejects an unusable task result %# without downloading",
    async (task, message) => {
        vi.useFakeTimers();
        const fetchMeshy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json({ result: "task-id" }))
            .mockResolvedValueOnce(Response.json(task));
        const check = expect(
            createAndReturnModel3d("A wooden chair", params),
        ).rejects.toThrow(message);
        await vi.advanceTimersByTimeAsync(5000);
        await check;
        expect(fetchMeshy).toHaveBeenCalledTimes(2);
    },
);

it("rejects images and overlong prompts without calling Meshy", async () => {
    const fetchMeshy = vi.spyOn(globalThis, "fetch");
    await expect(
        createAndReturnModel3d("chair", {
            ...params,
            image: ["https://example.com/input.png"],
        }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
        createAndReturnModel3d("a".repeat(801), params),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMeshy).not.toHaveBeenCalled();
});
