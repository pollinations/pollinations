import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { silentWav } from "../../../../gen.pollinations.ai/test/helpers/silent-wav.ts";

const MiB = 1024 ** 2;
const url = "https://gen.pollinations.dev/v1/audio/transcriptions";

export async function runUploads(gen, key) {
    const run = randomUUID();
    // Build fixtures on the runner before sending. Distinct content, filenames
    // and cache identities, also across workflow attempts.
    async function fixture(slot, bytes) {
        const wav = silentWav((bytes - 44) / 32000, 32000);
        const data = Buffer.from(await wav.arrayBuffer());
        data.write(run + slot, 44);
        const filename = `${run}-${slot}.wav`;
        const sha256 = createHash("sha256").update(data).digest("hex");
        const form = new FormData();
        form.set("model", "elevenlabs/scribe-v2");
        form.set("file", new Blob([data], { type: "audio/wav" }), filename);
        return {
            id: `${run}:${slot}`,
            form,
            data,
            receipt: { name: "file", filename, bytes, sha256 },
        };
    }

    async function send({ id, form, receipt }) {
        try {
            // Serialize on the runner and declare the exact length on the wire.
            const multipart = new Response(form);
            const body = await multipart.arrayBuffer();
            const r = await gen.fetch(url, {
                method: "POST",
                redirect: "manual",
                signal: AbortSignal.timeout(180000),
                headers: {
                    authorization: `Bearer ${key}`,
                    "x-benchmark-id": id,
                    "content-type": multipart.headers.get("content-type"),
                    "content-length": String(body.byteLength),
                },
                body,
            });
            const evidence = {
                id,
                status: r.status,
                isolate: r.headers.get("x-benchmark-isolate"),
                peers: (r.headers.get("x-benchmark-peers") || "")
                    .split(",")
                    .filter(Boolean),
            };
            console.log("upload-response", JSON.stringify(evidence));
            if (r.status !== 200) {
                // Error pages can echo request headers. Emit only recognized
                // diagnostic phrases and numeric Cloudflare error codes.
                const errorText = (await r.text()).slice(0, 16384);
                const signals =
                    errorText.match(
                        /error (?:code:?[ ]*)?[0-9]{4,5}|internal server error|internal error|cannot resolve|not found|not configured|exceeded memory|resource limit|preview token|permission denied|service binding|authentication error|remote proxy|no such service|not supported|invalid url|wrangler|insufficient balance/gi,
                    ) || [];
                console.error("upload-error", {
                    id,
                    ray: r.headers.get("cf-ray"),
                    type: r.headers.get("content-type"),
                    signals: [...new Set(signals)].slice(0, 12),
                });
            }
            assert.equal(r.status, 200);
            assert.notEqual(r.headers.get("x-cache"), "HIT");
            assert.deepEqual(JSON.parse((await r.json()).text), receipt);
            console.log("verified-drain", JSON.stringify(receipt));
            return evidence;
        } catch (error) {
            console.error("upload-failed", id, error.message);
            throw error;
        }
    }

    const probe = await fixture("probe", 64 * 1024);
    const preflight = await send(probe);
    assert.ok(preflight.isolate, "Small upload did not reach Gen");
    assert.deepEqual(preflight.peers, [probe.id]);
    const inputs = await Promise.all(
        ["a", "b", "c"].map((slot) => fixture(slot, 25 * MiB)),
    );
    // Keep the full reference files on the runner. Send just the multipart
    // framing and first 128 WAV bytes; the remaining PCM bytes are all zero.
    const templates = await Promise.all(
        inputs.map(async ({ form, data }) => {
            const wire = new Response(form);
            const body = Buffer.from(await wire.arrayBuffer());
            const start = body.indexOf(data.subarray(0, 128));
            assert.ok(start >= 0);
            return {
                type: wire.headers.get("content-type"),
                prefix: body.subarray(0, start + 128).toString("base64"),
                suffix: body.subarray(start + data.length).toString("base64"),
            };
        }),
    );
    const response = await gen.fetch(
        new URL("/benchmark/same-isolate", url).href,
        {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ run, inputs: templates }),
            signal: AbortSignal.timeout(180000),
        },
    );
    console.log("pinned-driver", response.status);
    assert.equal(response.status, 200);
    const events = [];
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(
        new TextDecoderStream(),
    )) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
            const event = JSON.parse(line);
            console.log("pinned-event", JSON.stringify(event));
            events.push(event);
        }
    }
    const ids = inputs.map((x) => x.id).sort();
    const overlap = events.find((e) => e.stage === "overlap");
    assert.ok(overlap?.isolate, "Missing three-way parsed-file checkpoint");
    assert.deepEqual(overlap.peers.sort(), ids);
    assert.deepEqual(events.at(-1), { stage: "end", errors: 0 });
    for (const input of inputs) {
        const result = events.find(
            (e) => e.stage === "result" && e.id === input.id,
        );
        assert.equal(result?.status, 200);
        assert.equal(result.isolate, overlap.isolate);
        assert.deepEqual(result.peers.split(",").sort(), ids);
        assert.notEqual(result.cache, "HIT");
        assert.deepEqual(result.receipt, input.receipt);
    }
}
