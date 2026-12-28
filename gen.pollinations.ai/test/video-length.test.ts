import {
    BufferTarget,
    EncodedAudioPacketSource,
    EncodedPacket,
    EncodedVideoPacketSource,
    Mp4OutputFormat,
    Output,
    WebMOutputFormat,
} from "mediabunny";
import { describe, expect, it } from "vitest";
import { videoSeconds } from "../src/utils/video-length.ts";

const SECONDS = 20;

const measure = (file: Uint8Array) =>
    videoSeconds(async (start, end) => file.slice(start, end), file.length);

/** A video of 20 seconds, 10 frames per second, with sound. */
async function video(kind: "mp4" | "fragmented" | "webm") {
    const isWebm = kind === "webm";
    const target = new BufferTarget();
    const output = new Output({
        format: isWebm
            ? new WebMOutputFormat()
            : new Mp4OutputFormat({
                  fastStart: kind === "mp4" ? "in-memory" : "fragmented",
              }),
        target,
    });
    const picture = new EncodedVideoPacketSource("vp9");
    const sound = new EncodedAudioPacketSource(isWebm ? "opus" : "aac");
    output.addVideoTrack(picture);
    output.addAudioTrack(sound);
    await output.start();
    // Opus: one frame of 20 ms. AAC: 1024 samples.
    const step = isWebm ? 0.02 : 1024 / 48_000;
    const audio = isWebm ? [0xf8, 0xff, 0xfe] : [0x21, 0x10, 0x04];
    let heard = 0;
    for (let frame = 0; frame < SECONDS * 10; frame++) {
        await picture.add(
            new EncodedPacket(
                new Uint8Array(40),
                frame % 10 ? "delta" : "key",
                frame / 10,
                0.1,
            ),
            {
                decoderConfig: {
                    codec: "vp09.00.10.08",
                    codedWidth: 64,
                    codedHeight: 64,
                },
            },
        );
        for (; heard * step < (frame + 1) / 10; heard++)
            await sound.add(
                new EncodedPacket(
                    new Uint8Array(audio),
                    "key",
                    heard * step,
                    step,
                ),
                {
                    decoderConfig: {
                        codec: isWebm ? "opus" : "mp4a.40.2",
                        numberOfChannels: 2,
                        sampleRate: 48_000,
                        ...(!isWebm && {
                            description: new Uint8Array([0x11, 0x90]),
                        }),
                    },
                },
            );
    }
    await output.finalize();
    return new Uint8Array(target.buffer as ArrayBuffer);
}

/** Where the content after each marker starts: a box type or element ID. */
function find(file: Uint8Array, marker: string | number[]) {
    const text = Buffer.from(file);
    const bytes = Buffer.from(marker as string, "latin1");
    const found: number[] = [];
    for (
        let at = text.indexOf(bytes);
        at >= 0;
        at = text.indexOf(bytes, at + 1)
    )
        found.push(at + bytes.length);
    return found;
}

/** Changes a 32-bit number in every box of a type. */
function patch(
    file: Uint8Array,
    type: string,
    offset: number,
    change: (value: number) => number,
) {
    const data = new DataView(file.buffer);
    const boxes = find(file, type);
    expect(boxes.length).toBeGreaterThan(0);
    for (const at of boxes)
        data.setUint32(at + offset, change(data.getUint32(at + offset)));
}

const join = (...files: Uint8Array[]) => new Uint8Array(Buffer.concat(files));
const rename = (file: Uint8Array, type: string) => {
    for (const at of find(file, type)) file.set(Buffer.from("free"), at - 4);
};

/** Sets the start time of WebM clusters to zero. */
function rewind(file: Uint8Array, from = 0) {
    for (const cluster of find(file, [0x1f, 0x43, 0xb6, 0x75]).slice(from)) {
        const at = cluster + file.subarray(cluster).indexOf(0xe7);
        file.fill(0, at + 2, at + 2 + (file[at + 1] & 0x7f));
    }
}

describe("videoSeconds", () => {
    it.each(["mp4", "fragmented", "webm"] as const)(
        "measures a %s video",
        async (kind) => {
            expect(await measure(await video(kind))).toBeCloseTo(SECONDS, 1);
        },
    );

    it("ignores the shorter length in MP4 headers", async () => {
        const file = await video("mp4");
        patch(file, "mvhd", 16, (units) => units / 10);
        patch(file, "tkhd", 20, (units) => units / 10);
        patch(file, "mdhd", 16, (units) => units / 10);
        expect(await measure(file)).toBeCloseTo(SECONDS, 1);
    });

    it("ignores the shorter length in a WebM header", async () => {
        const file = await video("webm");
        const [at] = find(file, [0x44, 0x89]);
        expect(file[at]).toBe(0x88);
        new DataView(file.buffer).setFloat64(at + 1, 2000);
        expect(await measure(file)).toBeCloseTo(SECONDS, 1);
    });

    it.each<
        [string, "mp4" | "fragmented" | "webm", (file: Uint8Array) => unknown]
    >([
        [
            "sample times squeezed below the sound they hold",
            "mp4",
            (file) => patch(file, "stts", 12, (units) => units / 10),
        ],
        [
            "samples without a time",
            "mp4",
            (file) => patch(file, "stts", 8, (count) => count / 10),
        ],
        [
            "samples outside the file",
            "mp4",
            (file) => patch(file, "stco", 20, () => 0x7fffffff),
        ],
        ["a second video behind the first", "mp4", (file) => join(file, file)],
        [
            "bytes after the last box",
            "mp4",
            (file) => join(file, new Uint8Array(9)),
        ],
        ["a cut-off end", "mp4", (file) => file.slice(0, -1)],
        [
            "fragments the index does not announce",
            "fragmented",
            (file) => rename(file, "mvex"),
        ],
        [
            "fragments that all start at zero",
            "fragmented",
            (file) => {
                patch(file, "tfdt", 4, () => 0);
                patch(file, "tfdt", 8, () => 0);
            },
        ],
        ["a second video behind the first", "webm", (file) => join(file, file)],
        [
            "bytes after the last cluster",
            "webm",
            (file) => join(file, new Uint8Array(9)),
        ],
        ["a cut-off end", "webm", (file) => file.slice(0, -1)],
        ["clusters that all start at zero", "webm", (file) => rewind(file)],
        [
            "last clusters that start at zero",
            "webm",
            (file) => rewind(file, -3),
        ],
    ])("refuses %s (%s)", async (_, kind, forge) => {
        const file = await video(kind);
        const forged = forge(file);
        await expect(
            measure(forged instanceof Uint8Array ? forged : file),
        ).rejects.toThrow();
    });
});
