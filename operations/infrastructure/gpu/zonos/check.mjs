import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";

// Exercise the private binding without publishing a test endpoint.
const proxy = await getPlatformProxy({
    configPath: fileURLToPath(new URL("./check.json", import.meta.url)),
    persist: false,
});
const text = "The sun is out, and our train leaves the station at noon.";
async function speech(format, reference) {
    const body = new FormData();
    body.set("text", text);
    body.set("format", format);
    if (reference) body.set("reference_audio", reference, "synthetic.mp3");
    const start = Date.now();
    const response = await proxy.env.ZONOS3_CONTAINER.fetch(
        "http://127.0.0.1:1920/speech",
        {
            method: "POST",
            body: reference ? body : JSON.stringify({ text, format }),
            headers: reference ? {} : { "content-type": "application/json" },
        },
    );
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
    const clip = await speech("mp3");
    await speech("pcm", clip);
} finally {
    await proxy.dispose();
}
