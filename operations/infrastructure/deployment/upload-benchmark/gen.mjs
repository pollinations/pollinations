// Private staging entry point, copied alongside the unmodified Vite build.

import { env } from "cloudflare:workers";
import gen from "./index.js";

export { GenerationCoordinatorV2 } from "./index.js";

// Applies to coordinator alarms too. No request may fall through to the network.
globalThis.fetch = (input, init) => {
    const req = new Request(input, init);
    if (
        req.url === "https://api.elevenlabs.io/v1/speech-to-text" &&
        req.method === "POST"
    )
        return env.SINK.fetch(req);
    throw new Error(
        `Unconfigured benchmark egress: ${new URL(req.url).hostname}`,
    );
};

let isolate;
const resident = new Map();

async function upload(request, bindings, ctx, report = () => {}) {
    const path = new URL(request.url).pathname;
    const id = request.headers.get("x-benchmark-id") ?? "";
    if (
        request.method !== "POST" ||
        path !== "/v1/audio/transcriptions" ||
        !/^[a-f0-9-]{36}:(probe|single|a|b|c)$/.test(id)
    )
        return new Response(null, { status: 404 });

    isolate ??= crypto.randomUUID();
    console.log("upload-entered", JSON.stringify({ isolate, id }));
    const [run, slot] = id.split(":");
    const observation = { isolate, peers: [] };
    // Hono's multipart parser calls raw.formData(). Hold the actual parsed
    // form briefly so resident files can overlap even with staggered delivery.
    const parse = request.formData.bind(request);
    request.formData = async () => {
        const form = await parse();
        const file = form.get("file");
        const bytes =
            slot === "probe"
                ? 64 * 1024
                : (slot === "single" ? 50 : 25) * 1024 ** 2;
        if (
            !(file instanceof File) ||
            file.size !== bytes ||
            form.get("model") !== "elevenlabs/scribe-v2"
        )
            throw new Error("Unexpected benchmark form");
        resident.set(id, observation);
        report({ stage: "parsed", id, isolate, bytes });
        console.log("upload-parsed", JSON.stringify({ isolate, id, bytes }));
        const deadline = Date.now() + 5000;
        try {
            do {
                const peers = [...resident.keys()].filter((key) =>
                    key.startsWith(`${run}:`),
                );
                if (
                    slot === "probe" ||
                    slot === "single" ||
                    peers.length === 3
                ) {
                    if (peers.length === 3)
                        report({ stage: "overlap", isolate, peers });
                    for (const key of peers) resident.get(key).peers = peers;
                    console.log(
                        "upload-resident",
                        JSON.stringify({ isolate, peers }),
                    );
                    break;
                }
                await scheduler.wait(25);
            } while (!observation.peers.length && Date.now() < deadline);
        } finally {
            resident.delete(id);
        }
        return form;
    };
    const response = await gen.fetch(request, bindings, ctx);
    const headers = new Headers(response.headers);
    headers.set("x-benchmark-isolate", isolate);
    headers.set("x-benchmark-peers", observation.peers.join(","));
    return new Response(response.body, {
        status: response.status,
        headers,
    });
}

export default {
    async fetch(request, bindings, ctx) {
        if (new URL(request.url).pathname !== "/benchmark/same-isolate")
            return upload(request, bindings, ctx);
        if (request.method !== "POST")
            return new Response(null, { status: 405 });
        const { run, inputs } = await request.json();
        if (!/^[0-9a-f-]{36}$/.test(run) || inputs.length !== 3)
            return new Response(null, { status: 400 });
        isolate ??= crypto.randomUUID();
        // One outer invocation pins all three ordinary Gen fetch calls to this
        // isolate. The separate sink Worker supplies the three streaming bodies.
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            async start(controller) {
                const report = (event) =>
                    controller.enqueue(
                        encoder.encode(`${JSON.stringify(event)}\n`),
                    );
                report({ stage: "start", isolate });
                const outcomes = await Promise.allSettled(
                    inputs.map(async (input, i) => {
                        const id = `${run}:${["a", "b", "c"][i]}`;
                        const source = await bindings.SINK.fetch(
                            "https://fixture.invalid/fixture",
                            {
                                method: "POST",
                                body: JSON.stringify(input),
                            },
                        );
                        if (!source.ok) throw new Error("Fixture rejected");
                        const inner = new Request(
                            "https://gen.pollinations.dev/v1/audio/transcriptions",
                            {
                                method: "POST",
                                headers: {
                                    authorization:
                                        request.headers.get("authorization"),
                                    "x-benchmark-id": id,
                                    "content-type": input.type,
                                    "content-length":
                                        source.headers.get("content-length"),
                                },
                                body: source.body,
                            },
                        );
                        const r = await upload(inner, bindings, ctx, report);
                        const receipt = r.ok
                            ? JSON.parse((await r.json()).text)
                            : null;
                        report({
                            stage: "result",
                            id,
                            isolate: r.headers.get("x-benchmark-isolate"),
                            peers: r.headers.get("x-benchmark-peers"),
                            status: r.status,
                            cache: r.headers.get("x-cache"),
                            receipt,
                        });
                    }),
                );
                report({
                    stage: "end",
                    errors: outcomes.filter((x) => x.status === "rejected")
                        .length,
                });
                controller.close();
            },
        });
        return new Response(body, {
            headers: { "content-type": "application/x-ndjson" },
        });
    },
};
