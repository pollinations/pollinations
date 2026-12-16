import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { experimental_readRawConfig, getPlatformProxy } from "wrangler";

// Exercise only Gen's private speech bindings, with no public test endpoint.
const { rawConfig } = experimental_readRawConfig({
    config: resolve("gen.pollinations.ai/wrangler.toml"),
});
const production = process.env.CLOUDFLARE_ACCOUNT_ID === rawConfig.account_id;
const { services, vpc_networks } = rawConfig.env.production;
const service = services.find((s) => s.binding === "ZONOS3_CONTAINER");
assert(service);
const configPath = resolve(process.env.RUNNER_TEMP, "zonos-check.json");
writeFileSync(
    configPath,
    JSON.stringify({
        name: "zonos-check",
        compatibility_date: "2026-10-01",
        workers_dev: false,
        preview_urls: false,
        services: [{ ...service, remote: true }],
        ...(production && {
            vpc_networks: vpc_networks.filter(
                (v) => v.binding === "ZONOS3_VPC",
            ),
        }),
    }),
);
const proxy = await getPlatformProxy({ configPath, persist: false });
const text = "The sun is out, and our train leaves the station at noon.";
async function speech(binding, format, reference) {
    const body = new FormData();
    body.set("text", text);
    body.set("format", format);
    if (reference) body.set("reference_audio", reference, "synthetic.mp3");
    // Serialize in Node so the remote binding preserves the multipart boundary.
    const encoded = reference
        ? new Response(body)
        : Response.json({ text, format });
    const payload = await encoded.arrayBuffer();
    const start = Date.now();
    const send = () =>
        proxy.env[binding].fetch("http://127.0.0.1:1920/speech", {
            method: "POST",
            body: payload.slice(0),
            headers: Object.fromEntries(encoded.headers),
        });
    let response = await send();
    // Newly created apps may briefly have no placement. Only the release probe retries.
    if (
        binding === "ZONOS3_CONTAINER" &&
        !reference &&
        response.status === 503
    ) {
        console.warn(
            "ZONOS placement unavailable on first probe, checking again in 30 seconds",
        );
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 30000));
        response = await send();
    }
    assert.equal(response.status, 200);
    assert.equal(
        response.headers.get("content-type"),
        format === "mp3" ? "audio/mpeg" : "audio/pcm",
    );
    const audio = await response.blob();
    assert(audio.size > 4096);
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (format === "mp3")
        assert(
            bytes[0] === 255 ||
                String.fromCharCode(...bytes.slice(0, 3)) === "ID3",
        );
    else assert(bytes.length % 2 === 0 && bytes.some((b) => b !== 0));
    console.log(
        binding,
        format,
        reference ? "reference" : "alloy",
        audio.size,
        "bytes",
        Date.now() - start,
        "ms",
    );
    return audio;
}
try {
    for (const binding of production
        ? ["ZONOS3_VPC", "ZONOS3_CONTAINER"]
        : ["ZONOS3_CONTAINER"]) {
        const clip = await speech(binding, "mp3");
        await speech(binding, "pcm", clip);
    }
} finally {
    await proxy.dispose();
}
