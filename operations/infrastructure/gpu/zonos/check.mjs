import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const url = "http://127.0.0.1:1920/speech";
const text = "The sun is out, and our train leaves the station at noon.";

// start.sh opens the speech port only after the model is ready.
for (let attempt = 0; ; attempt++) {
    try {
        await fetch(url, { method: "HEAD" });
        break;
    } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED" || attempt >= 90) throw error;
        await sleep(1000);
    }
}

async function speech(format, reference) {
    const body = reference ? new FormData() : JSON.stringify({ text, format });
    if (reference) {
        body.set("text", text);
        body.set("format", format);
        body.set("reference_audio", reference, "synthetic.mp3");
    }

    const start = Date.now();
    const response = await fetch(url, {
        method: "POST",
        headers: reference ? {} : { "content-type": "application/json" },
        body,
    });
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
        "ZONOS image",
        format,
        reference ? "reference" : "alloy",
        audio.size,
        "bytes",
        Date.now() - start,
        "ms",
    );
    return audio;
}

const clip = await speech("mp3");
await speech("pcm", clip);
