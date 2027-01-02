import { describe, expect, it } from "vitest";
import { cleanAudio } from "../src/audio/clean-audio.ts";
import { silentWav } from "./helpers/silent-wav.ts";

// What ffmpeg and ElevenLabs decode from these files was checked by hand on
// 2026-12-29; the tests pin the bytes that made those checks hold.

const HEADER = 8258;

/** Half a second of a 500 Hz tone, encoded by LAME at 8 kHz mono, 8 kbps. */
const TONE_MP3 =
    "/+MYxAANMAMGWUEAApJIRf//wAfB8H3ygIBjB8H3xBlwQduWD78QAhKcoH+DhzEAP6wcOYgB/WBDmQB/gQ5w/0e9MiaIETP+/+MYxAYOaPa4AZSgAEVGVJoc7/EJhjQyKA5Pwif4RPgFtQbwigSaIMRYGVvgyt8xLpdSLxeRO/yoiCoKiI9/4KoDAAbDYD///+MYxAcOSLZ5udYAAv+rZaBeHKIOHwgEATAwbBXAwrMlA1gDJAxeBvAOB6IUBs0NIzIKag1/+j/T//8l/p/21f//q//+EeN8/+MYxAgG4tYgALgO6BlrJ//6v/qHf/////f//1//+VGV//+r//4R43wZayf/+r/6h3/////3//9f//lRlf//q//+EeN8GWsn/+MYxCcG4tYgALgO6P/6v/qHf/////f//1//+VGVgHcAAJAAPA///q+n6c4QAuhxYGExOBg/FgcOE4DgwAUHA+QgI4y+HGdP/+MYxEYG4tYgALgO6P//////p/2/5NUAMAAMMMMP/IoTjEA/xBAiAZcC4DhH/CfycFIBgAAzIMrfBlb4GkKhb2T5DyDm///k/+MYxGUM0K6PGVUQAjxZZEyyOeT5iRf///K6JNm6JfN0S+b////sZm7A+Aw8D//+Aw8JxoeE7v//zSTgEQFLQAP/2qqqf+1V/+MYxGwYMiK5kZOgAFU5/VHEiUz6JAwCAQCw4GJU5pEiFf4KDDfxBRv9BQYb/QUKG/FBgr/BZUxBTUUzLjk5LjVVVVVVVVVV/+MYxEYNQLbAecYIAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV";

const join = (...parts: (string | number[] | Uint8Array)[]) =>
    new Blob(
        parts.map((part) =>
            typeof part === "string" ? part : new Uint8Array(part),
        ),
    );
const uint32 = (value: number) => [
    ...new Uint8Array(new Uint32Array([value]).buffer),
];

function wav(
    samples: number[],
    {
        tag = 1,
        bits = 16,
        channels = 1,
        rate = 8000,
        block = undefined as number | undefined,
        size = samples.length,
    } = {},
) {
    const format = [tag, 0, channels, 0, ...uint32(rate), 9, 9, 9, 9];
    return join(
        "RIFF\0\0\0\0WAVELIST",
        uint32(3),
        "odd\0",
        "fmt ",
        uint32(16),
        [...format, block ?? (channels * bits) / 8, 0, bits, 0],
        "data",
        uint32(size),
        samples,
    );
}

/** A 44.1 kHz stereo frame of 1152 samples, unless the header says otherwise. */
function frame(header = [0xff, 0xfb, 0x90, 0x00], length = 417, text = "") {
    const bytes = new Uint8Array(length).fill(1);
    bytes.set(header);
    if (text) bytes.set(new TextEncoder().encode(text), 36);
    return bytes;
}
const frames = (count: number) => Array.from({ length: count }, () => frame());

async function read(file: Blob, maxSeconds = 600) {
    const clean = await cleanAudio(file, maxSeconds);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for await (const chunk of clean.chunks())
        chunks.push(new Uint8Array(chunk));
    const bytes = await new Response(new Blob(chunks)).bytes();
    expect(bytes.length).toBe(clean.size);
    const view = new DataView(bytes.buffer);
    return { ...clean, bytes, view };
}

const refusal = (file: Blob, message: RegExp) =>
    expect(cleanAudio(file, 600)).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(message),
    });

describe("cleanAudio WAV", () => {
    it.each([
        [1, 8, [0, 128, 255], [-1, 0, 127 / 128]],
        [1, 16, [0, 128, 0, 0, 255, 127], [-1, 0, 32767 / 32768]],
        [1, 24, [0, 0, 128, 0, 0, 64], [-1, 0.5]],
        [1, 32, [0, 0, 0, 128, 0, 0, 0, 64], [-1, 0.5]],
        [3, 32, [0, 0, 0, 63, 0, 0, 128, 191], [0.5, -1]],
        // Non-finite samples become silence without changing the duration.
        [
            3,
            32,
            [
                ...new Uint8Array(
                    new Float32Array([NaN, Infinity, -Infinity, 0.5]).buffer,
                ),
            ],
            [0, 0, 0, 0.5],
        ],
    ])(
        "rewrites format %i with %i bits as float under a new header",
        async (tag, bits, data, expected) => {
            const { bytes, view, seconds, type } = await read(
                wav(data, { tag, bits }),
            );
            expect(type).toBe("audio/wav");
            expect(seconds).toBe(expected.length / 8000);
            expect(view.getUint32(4, true)).toBe(bytes.length - 8);
            expect(view.getUint16(20, true)).toBe(3);
            expect(view.getUint32(28, true)).toBe(8000 * 4);
            // Readers identify a file by its first bytes: keep them ours.
            expect(bytes.subarray(58, HEADER - 8).every((b) => !b)).toBe(true);
            const samples = expected.map((_, index) =>
                view.getFloat32(HEADER + index * 4, true),
            );
            samples.forEach((sample, index) => {
                expect(sample).toBeCloseTo(expected[index], 6);
            });
        },
    );

    it("counts the bytes, not the size the header declares", async () => {
        const samples = Array(8000 * 2).fill(1);
        for (const size of [0, 0xffffffff, 1_000_000])
            expect((await read(wav(samples, { size }))).seconds).toBe(1);
        const short = await read(wav(samples, { size: 8000 }));
        expect(short.seconds).toBe(0.5);
        expect(short.bytes.length).toBe(HEADER + 4000 * 4);
    });

    it("refuses layouts that do not give a length", async () => {
        const data = [0, 0, 0, 0, 0, 0, 0, 0];
        for (const file of [
            wav(data, { block: 4 }),
            wav(data, { tag: 2, bits: 4 }),
            wav(data, { tag: 0x55 }),
            wav(data, { tag: 3, bits: 64 }),
            wav(data, { rate: 100 }),
        ])
            await refusal(file, /uncompressed/);
        await refusal(wav([]), /empty/);
        await refusal(join("RIFF\0\0\0\0WAVE"), /valid WAV or MP3/);
    });

    it("refuses audio over the limit", async () => {
        await refusal(silentWav(601, 8000), /10 minutes or shorter/);
        expect((await read(silentWav(600, 8000))).seconds).toBe(600);
    });
});

describe("cleanAudio MP3", () => {
    it("sends the decoded sound, as long as it counted", async () => {
        const tone = Uint8Array.from(atob(TONE_MP3), (c) => c.charCodeAt(0));
        const tag = new Uint8Array(128);
        tag.set(new TextEncoder().encode("TAG"));
        const { bytes, view, seconds } = await read(
            join("ID3\x04\0\0\0\0\0\x02", [7, 7, 0, 0], tone, tag),
        );
        expect(seconds).toBe(5184 / 8000);
        expect(view.getUint16(20, true)).toBe(3);
        expect(view.getUint32(46, true)).toBe(5184);
        expect(bytes.length).toBe(HEADER + 5184 * 4);
        // What ffmpeg decodes from samples 2000 to 2008 of the same file.
        [-0.181, 0.001, 0.183, 0.337, 0.439, 0.475, 0.439, 0.335].forEach(
            (sample, index) => {
                expect(
                    view.getFloat32(HEADER + (2000 + index) * 4, true),
                ).toBeCloseTo(sample, 2);
            },
        );
    });

    it("does not repeat the last audible frame over damaged frames", async () => {
        const tone = Uint8Array.from(atob(TONE_MP3), (c) => c.charCodeAt(0));
        const damaged = new Uint8Array(72).fill(255);
        damaged.set(tone.subarray(0, 4));
        const { bytes } = await read(
            join(tone.subarray(0, 4 * 72), damaged, damaged),
        );
        const end = HEADER + 4 * 576 * 4;
        expect(bytes.subarray(end - 576 * 4, end).some(Boolean)).toBe(true);
        expect(bytes.subarray(end).some(Boolean)).toBe(false);
    });

    it("reuses the read window across padded tags and bounds tag parsing", async () => {
        const tag = "\0ID3\x04\0\0\0\0\0\0";
        const file = join(tag.repeat(64), frame(), new Uint8Array(1024 * 1024));
        let copied = 0;
        const slice = file.slice.bind(file);
        file.slice = (...args) => {
            const part = slice(...args);
            copied += part.size;
            return part;
        };
        expect((await read(file)).seconds).toBe(1152 / 44_100);
        expect(copied).toBeLessThan(3 * file.size);
        await refusal(join(tag.repeat(101), frame()), /too many/i);
    });

    it("keeps the length of frames it cannot decode", async () => {
        const damaged = frames(250).map((bytes, index) => bytes.fill(index, 4));
        const { bytes, seconds } = await read(join(...damaged));
        expect(seconds).toBe((250 * 1152) / 44_100);
        expect(bytes.length).toBe(HEADER + 250 * 1152 * 2 * 4);
    });

    it.each(["Xing", "Info", "VBRI"])(
        "drops an %s frame instead of trusting its length",
        async (name) => {
            const { seconds, bytes } = await read(
                join(frame(undefined, 417, name), ...frames(2)),
            );
            expect(seconds).toBe((2 * 1152) / 44_100);
            expect(bytes.length).toBe(HEADER + 2 * 1152 * 2 * 4);
        },
    );

    it("counts MPEG-2 and MPEG-2.5 frames by their own rules", async () => {
        // 64 kbps at 22.05 kHz, then at 11.025 kHz.
        const mpeg2 = frame([0xff, 0xf3, 0x80, 0], 208);
        const mpeg25 = frame([0xff, 0xe3, 0x80, 0], 417);
        expect((await read(join(mpeg2, mpeg2))).seconds).toBe(1152 / 22_050);
        expect((await read(join(mpeg25, mpeg25))).seconds).toBe(1152 / 11_025);
    });

    it("counts every frame of joined files and drops a cut one", async () => {
        const { seconds } = await read(
            join(
                ...frames(2),
                frame(undefined, 417, "Info"),
                ...frames(2),
                frame().slice(0, 100),
            ),
        );
        expect(seconds).toBe((5 * 1152) / 44_100);
    });

    it("refuses anything that leaves the length unclear", async () => {
        const junk = new Uint8Array(500).fill(9);
        const id3 = "ID3\x04\0\0\0\0\0\0";
        await refusal(join(...frames(2), junk, ...frames(2)), /unclear/);
        await refusal(join(...frames(2), junk), /unclear/);
        await refusal(join(...frames(2), id3, ...frames(2)), /unclear/);
        await refusal(join(junk, ...frames(2)), /valid WAV or MP3/);
        // Free format, which does not state its frame size.
        const free = frame([0xff, 0xfb, 0x00, 0x00]);
        await refusal(join(free, free), /valid WAV or MP3/);
        await refusal(join(...frames(2), free, free), /unclear/);
        // 48 kHz, then mono.
        const other = [
            frame([0xff, 0xfb, 0x94, 0], 384),
            frame([0xff, 0xfb, 0x90, 0xc0]),
        ];
        for (const next of other)
            await refusal(join(...frames(2), next), /changes sample rate/);
        await refusal(join("not audio"), /valid WAV or MP3/);
        await refusal(new Blob([]), /valid WAV or MP3/);
    });

    it("streams ten minutes of 48 kHz stereo in bounded chunks", async () => {
        const stereo = frame([0xff, 0xfb, 0x94, 0], 384);
        const file = new Blob(Array(25_000).fill(stereo));
        const clean = await cleanAudio(file, 600.1);
        expect(clean.seconds).toBe(600);
        let bytes = 0;
        for await (const chunk of clean.chunks()) {
            expect(chunk.byteLength).toBeLessThan(1024 * 1024);
            bytes += chunk.byteLength;
        }
        expect(bytes).toBe(HEADER + 600 * 48_000 * 2 * 4);
        expect(bytes).toBe(clean.size);
    }, 15_000);

    it("stops counting at the limit", async () => {
        await expect(cleanAudio(join(...frames(40)), 1)).rejects.toMatchObject({
            status: 400,
        });
    });
});
