import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";

export default {
    async fetch(request) {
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
