import { describe, expect, it } from "vitest";
import { streamForm } from "../src/utils/stream-form.ts";

/** Raw bytes as text, one character per byte, with the boundary normalized. */
async function wireBody(body: BodyInit, contentType: string) {
    const boundary = /boundary="?([^";]+)/.exec(contentType)?.[1] ?? "";
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    return new TextDecoder("latin1")
        .decode(bytes)
        .replaceAll(boundary, "BOUNDARY");
}

describe("streamForm", () => {
    it("sends the same bytes as a native form", async () => {
        // Longer than one chunk.
        const bytes = new Uint8Array(600_000).map((_, i) => i % 251);
        const form = new FormData();
        form.append("model", "scribe_v2");
        form.append("part\\name", "value");
        form.append("prompt", 'Zürich, "quoted" 🎧\nsecond line');
        form.append("timestamp_granularities[]", "word");
        form.append("timestamp_granularities[]", "segment");
        form.append(
            "file",
            new File([bytes], 'audio\\réc "1"\n.wav', {
                type: "audio/wav",
            }),
        );
        form.append("empty", new File([], "none"));

        const native = new Response(form);
        const streamed = streamForm(form);
        expect(await wireBody(streamed.body, streamed.contentType)).toBe(
            await wireBody(
                await native.clone().arrayBuffer(),
                native.headers.get("content-type") ?? "",
            ),
        );
    });

    it("sends a generated file across chunk boundaries", async () => {
        const file = {
            name: "clip.wav",
            type: "audio/wav",
            size: 4,
            async *chunks() {
                yield new Uint8Array([0, 1]);
                yield new Uint8Array([254, 255]);
            },
        };
        const { body, contentType } = streamForm([["file", file]]);
        const form = await new Response(body, {
            headers: { "content-type": contentType },
        }).formData();
        const received = form.get("file") as File;
        expect(received.name).toBe(file.name);
        expect(received.type).toBe(file.type);
        expect(new Uint8Array(await received.arrayBuffer())).toEqual(
            new Uint8Array([0, 1, 254, 255]),
        );
    });

    it.each([
        ["part\\", "clip.wav"],
        ["file", "clip\\\\"],
    ])(
        "rejects a trailing backslash like native FormData (%j, %j)",
        (name, filename) => {
            const form = new FormData();
            form.append(name, new File(["audio"], filename));
            expect(() => new Response(form)).toThrow(TypeError);
            expect(() => streamForm(form)).toThrow(TypeError);
        },
    );

    it("fails the request when the file cannot be read", async () => {
        const file = new File(["audio"], "a.wav");
        file.slice = () => {
            throw new Error("lost");
        };
        // FormData keeps its own File, so hand the broken one over directly.
        const entries = [["file", file]] as unknown as FormData;
        await expect(
            new Response(streamForm(entries).body).arrayBuffer(),
        ).rejects.toThrow();
    });
});
