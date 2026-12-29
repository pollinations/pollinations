import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";

export default {
    async fetch(request) {
        if (
            request.method === "POST" &&
            new URL(request.url).pathname === "/fixture"
        ) {
            const { prefix, suffix } = await request.json();
            if (prefix.length > 4096 || suffix.length > 1024)
                return new Response(null, { status: 400 });
            const first = Buffer.from(prefix, "base64"),
                last = Buffer.from(suffix, "base64");
            let remaining = 25 * 1024 ** 2 - 128;
            const size = first.length + remaining + last.length;
            const block = new Uint8Array(64 * 1024);
            const stream = new ReadableStream({
                pull(controller) {
                    if (remaining === 25 * 1024 ** 2 - 128)
                        controller.enqueue(first);
                    if (remaining) {
                        const n = Math.min(remaining, block.length);
                        controller.enqueue(block.subarray(0, n));
                        remaining -= n;
                    } else {
                        controller.enqueue(last);
                        controller.close();
                    }
                },
            });
            const fixed = new FixedLengthStream(size);
            stream.pipeTo(fixed.writable).catch(() => {});
            return new Response(fixed.readable);
        }
        if (
            request.method !== "POST" ||
            new URL(request.url).pathname !== "/v1/speech-to-text"
        )
            return new Response(null, { status: 404 });
        const parser = Busboy({ headers: Object.fromEntries(request.headers) });
        let receipt,
            model,
            count = 0;
        parser.on("file", (name, stream, { filename }) => {
            count++;
            let bytes = 0;
            const hash = createHash("sha256");
            stream.on("data", (chunk) => {
                bytes += chunk.length;
                hash.update(chunk);
            });
            stream.on("end", () => {
                receipt = { name, filename, bytes, sha256: hash.digest("hex") };
            });
        });
        parser.on("field", (name, value) => {
            if (name === "model_id") model = value;
        });
        await pipeline(Readable.fromWeb(request.body), parser);
        if (count !== 1 || receipt?.name !== "file" || model !== "scribe_v2")
            return new Response("Unexpected provider form", { status: 400 });
        console.log("upload-drained", JSON.stringify(receipt));
        return Response.json({
            text: JSON.stringify(receipt),
            language_code: "en",
            audio_duration_secs: (receipt.bytes - 44) / 32000,
            words: [],
        });
    },
};
