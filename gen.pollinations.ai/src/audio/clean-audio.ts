import { UpstreamError } from "@shared/error.ts";
import minimp3 from "minimp3-wasm/dist/decoder.opt.wasm";
import type { StreamedFile } from "../utils/stream-form.ts";

/**
 * A WAV copy of an uploaded WAV or MP3, holding only samples counted here, for
 * a provider that charges by length and accepts any length.
 *
 * Nothing the upload says about its length is trusted, and nothing in it can
 * be read as another format. ElevenLabs decodes like ffmpeg, which looks for
 * other formats in two places (both seen to turn 1 second into 12 or more):
 * - the start of the file, so a zero-filled chunk we write covers it;
 * - 16-bit samples, so every sample is rewritten as 32-bit float.
 */
export type CleanAudio = StreamedFile & { seconds: number };

const READ_BYTES = 1024 * 1024;
// A multiple of every sample size below.
const CONVERT_BYTES = 240_000;
const PADDING_BYTES = 8192;
// Under 1 MB of decoded samples at a time.
const DECODE_FRAMES = 100;
const MAX_WAV_CHUNKS = 100;

function refuse(message: string): never {
    throw new UpstreamError(400, { message });
}

const UNREADABLE = "Upload a valid WAV or MP3 file.";
const AMBIGUOUS =
    "This MP3 holds data that is not audio between or after its frames, so its length is unclear. Convert it again and retry.";

const ascii = (bytes: Uint8Array, start: number, length: number) =>
    String.fromCharCode(...bytes.subarray(start, start + length));

const viewOf = (bytes: Uint8Array) =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Reads a file in windows, because `arrayBuffer()` copies all of it. */
function windowReader(file: Blob) {
    let base = 0;
    let bytes = new Uint8Array(0);
    return async (at: number, length?: number): Promise<Uint8Array> => {
        if (at < base || at + (length ?? 1) > base + bytes.length) {
            base = at;
            bytes = new Uint8Array(
                await file.slice(at, at + READ_BYTES).arrayBuffer(),
            );
        }
        // Padding can be scanned up to the end of the current window.
        return bytes.subarray(
            at - base,
            length === undefined ? undefined : at - base + length,
        );
    };
}

export async function cleanAudio(
    file: Blob,
    maxSeconds: number,
): Promise<CleanAudio> {
    const read = windowReader(file);
    const start = await read(0, 12);
    const clean =
        ascii(start, 0, 4) === "RIFF" && ascii(start, 8, 4) === "WAVE"
            ? await cleanWav(file, read)
            : await cleanMp3(file, read, maxSeconds);
    if (!(clean.seconds > 0)) refuse("The audio file is empty.");
    if (clean.seconds > maxSeconds) refuseLength(maxSeconds);
    return clean;
}

function refuseLength(maxSeconds: number): never {
    refuse(
        `Source audio must be ${Math.floor(maxSeconds / 60)} minutes or shorter.`,
    );
}

type Read = ReturnType<typeof windowReader>;

const FLOAT = 3;
const EXTENSIBLE = 0xfffe;

/** Sample readers by `format:bits`; each returns -1 to 1. */
const SAMPLES: Record<string, (view: DataView, at: number) => number> = {
    "1:8": (view, at) => (view.getUint8(at) - 128) / 128,
    "1:16": (view, at) => view.getInt16(at, true) / 32_768,
    "1:24": (view, at) =>
        (view.getUint16(at, true) + view.getInt8(at + 2) * 65_536) / 8_388_608,
    "1:32": (view, at) => view.getInt32(at, true) / 2_147_483_648,
    "3:32": (view, at) => {
        const sample = view.getFloat32(at, true);
        return Number.isFinite(sample) ? sample : 0;
    },
};

async function cleanWav(file: Blob, read: Read): Promise<CleanAudio> {
    let format: Uint8Array | undefined;
    let at = 12;
    for (let chunks = 0; chunks < MAX_WAV_CHUNKS; chunks++) {
        const head = await read(at, 8);
        if (head.length < 8) break;
        const name = ascii(head, 0, 4);
        const size = viewOf(head).getUint32(4, true);
        at += 8;
        if (name === "fmt ") format = (await read(at, 40)).slice(0, size);
        if (name !== "data") {
            at += size + (size % 2);
            continue;
        }
        if (!format || format.length < 16) break;
        const view = viewOf(format);
        let tag = view.getUint16(0, true);
        if (tag === EXTENSIBLE && format.length >= 26)
            tag = view.getUint16(24, true);
        const channels = view.getUint16(2, true);
        const rate = view.getUint32(4, true);
        const bits = view.getUint16(14, true);
        const sample = SAMPLES[`${tag}:${bits}`];
        const frameBytes = (channels * bits) / 8;
        if (
            !sample ||
            channels < 1 ||
            channels > 8 ||
            rate < 8000 ||
            rate > 192_000 ||
            view.getUint16(12, true) !== frameBytes
        )
            refuse(
                "WAV audio must be uncompressed 8, 16, 24 or 32-bit PCM or 32-bit float.",
            );
        // Recorders that stream leave the size empty or at its maximum.
        const left = file.size - at;
        const declared = size === 0 || size === 0xffffffff ? left : size;
        const frames = Math.floor(Math.min(declared, left) / frameBytes);
        const header = wavHeader(channels, rate, frames);
        const start = at;
        const end = at + frames * frameBytes;
        return {
            name: "audio.wav",
            type: "audio/wav",
            seconds: frames / rate,
            size: header.length + frames * channels * 4,
            async *chunks() {
                yield header;
                for (let from = start; from < end; from += CONVERT_BYTES) {
                    const source = new DataView(
                        await file
                            .slice(from, Math.min(from + CONVERT_BYTES, end))
                            .arrayBuffer(),
                    );
                    const count = source.byteLength / (bits / 8);
                    const output = new DataView(new ArrayBuffer(count * 4));
                    for (let index = 0; index < count; index++)
                        output.setFloat32(
                            index * 4,
                            sample(source, (index * bits) / 8),
                            true,
                        );
                    yield new Uint8Array(output.buffer);
                }
            },
        };
    }
    refuse(UNREADABLE);
}

/** The start of a 32-bit float WAV file. */
function wavHeader(channels: number, rate: number, frames: number) {
    const dataBytes = frames * channels * 4;
    const bytes = new Uint8Array(12 + 8 + 18 + 12 + 8 + PADDING_BYTES + 8);
    const view = viewOf(bytes);
    let at = 0;
    const text = (value: string) => {
        for (const letter of value) view.setUint8(at++, letter.charCodeAt(0));
    };
    const uint32 = (value: number) => {
        view.setUint32(at, value, true);
        at += 4;
    };
    const uint16 = (value: number) => {
        view.setUint16(at, value, true);
        at += 2;
    };
    text("RIFF");
    uint32(bytes.length - 8 + dataBytes);
    text("WAVEfmt ");
    uint32(18);
    uint16(FLOAT);
    uint16(channels);
    uint32(rate);
    uint32(rate * channels * 4);
    uint16(channels * 4);
    uint16(32);
    uint16(0);
    text("fact");
    uint32(4);
    uint32(frames);
    text("JUNK");
    uint32(PADDING_BYTES);
    at += PADDING_BYTES;
    text("data");
    uint32(dataBytes);
    return bytes;
}

const MPEG1_KBPS = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MPEG2_KBPS = [
    0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];
const MPEG1_RATES = [44_100, 48_000, 32_000];

/** The frame starting here, or undefined. Free-format frames do not state their size. */
function mp3Frame(head: Uint8Array) {
    if (head.length < 4 || head[0] !== 0xff || (head[1] & 0xe0) !== 0xe0)
        return;
    const version = (head[1] >> 3) & 3;
    const layer = (head[1] >> 1) & 3;
    const mpeg1Rate = MPEG1_RATES[(head[2] >> 2) & 3];
    const mpeg1 = version === 3;
    const kbps = (mpeg1 ? MPEG1_KBPS : MPEG2_KBPS)[head[2] >> 4];
    if (version === 1 || layer !== 1 || !mpeg1Rate || !kbps) return;
    // MPEG-2 halves the sample rate and MPEG-2.5 quarters it.
    const rate = mpeg1Rate / (mpeg1 ? 1 : version === 2 ? 2 : 4);
    const samples = mpeg1 ? 1152 : 576;
    return {
        rate,
        samples,
        channels: head[3] >> 6 === 3 ? 1 : 2,
        bytes: Math.floor((samples * kbps * 125) / rate) + ((head[2] >> 1) & 1),
    };
}

/** Skips ID3 and APE tags and zero bytes. */
async function skipTags(
    file: Blob,
    read: Read,
    start: number,
): Promise<number> {
    let at = start;
    let tags = 0;
    while (at < file.size) {
        const head = await read(at, 32);
        if (head[0] === 0) {
            const bytes = await read(at);
            const next = bytes.findIndex((byte) => byte !== 0);
            at += next < 0 ? bytes.length : next;
            continue;
        }
        if (ascii(head, 0, 3) === "ID3" && head.length >= 10)
            at +=
                10 +
                ((head[6] & 127) << 21) +
                ((head[7] & 127) << 14) +
                ((head[8] & 127) << 7) +
                (head[9] & 127) +
                (head[5] & 16 ? 10 : 0);
        else if (ascii(head, 0, 3) === "TAG") at += 128;
        else if (ascii(head, 0, 8) === "APETAGEX" && head.length === 32)
            at += 32 + viewOf(head).getUint32(12, true);
        else break;
        if (++tags > 100) refuse("Too many MP3 metadata tags.");
    }
    return at;
}

/** An encoder's first frame can hold only a length, seek points and its name. */
async function isInfoFrame(
    read: Read,
    at: number,
    frame: NonNullable<ReturnType<typeof mp3Frame>>,
): Promise<boolean> {
    const bytes = await read(at, 40);
    const sideInfo =
        frame.samples === 1152
            ? frame.channels === 1
                ? 17
                : 32
            : frame.channels === 1
              ? 9
              : 17;
    return (
        ["Xing", "Info"].includes(ascii(bytes, 4 + sideInfo, 4)) ||
        ascii(bytes, 36, 4) === "VBRI"
    );
}

async function cleanMp3(
    file: Blob,
    read: Read,
    maxSeconds: number,
): Promise<CleanAudio> {
    let start = await skipTags(file, read, 0);
    const first = mp3Frame(await read(start, 4));
    if (!first) refuse(UNREADABLE);
    if (await isInfoFrame(read, start, first)) start += first.bytes;

    // Only this unbroken run of equal frames is counted and decoded.
    let end = start;
    let frames = 0;
    while (true) {
        const frame = mp3Frame(await read(end, 4));
        if (!frame) break;
        if (frame.rate !== first.rate || frame.channels !== first.channels)
            refuse(
                "This MP3 changes sample rate or channels partway. Convert it again and retry.",
            );
        // The last frame of a cut recording.
        if (end + frame.bytes > file.size) break;
        end += frame.bytes;
        frames++;
        if ((frames * first.samples) / first.rate > maxSeconds)
            refuseLength(maxSeconds);
    }
    const rest = await skipTags(file, read, end);
    const cutFrame = mp3Frame(await read(rest, 4));
    if (file.size - rest >= 4 && !(rest === end && cutFrame)) refuse(AMBIGUOUS);

    const { rate, channels, samples } = first;
    const header = wavHeader(channels, rate, frames * samples);
    return {
        name: "audio.wav",
        type: "audio/wav",
        seconds: (frames * samples) / rate,
        size: header.length + frames * samples * channels * 4,
        async *chunks() {
            yield header;
            const read = windowReader(file);
            const decode = mp3Decoder();
            let at = start;
            for (let done = 0; done < frames; done += DECODE_FRAMES) {
                const count = Math.min(DECODE_FRAMES, frames - done);
                const output = new Float32Array(count * samples * channels);
                for (let index = 0; index < count; index++) {
                    const frame = mp3Frame(await read(at, 4));
                    if (!frame) throw new Error("The MP3 file changed.");
                    decode(
                        await read(at, frame.bytes),
                        output.subarray(
                            index * samples * channels,
                            (index + 1) * samples * channels,
                        ),
                    );
                    at += frame.bytes;
                }
                yield new Uint8Array(output.buffer);
            }
        },
    };
}

type Minimp3 = {
    memory: WebAssembly.Memory;
    decoder_init(): void;
    decoder_set_mp3_data_size(bytes: number): void;
    decoder_mp3_data_offset(): number;
    decoder_decode(seconds: number): void;
    decoder_pcm_data_offset(): number;
    decoder_pcm_data_size(): number;
};

/**
 * Decodes one frame after another into 32-bit float samples. A frame without
 * usable audio stays silent, so every frame fills exactly its own length.
 */
function mp3Decoder() {
    const wasm = new WebAssembly.Instance(minimp3)
        .exports as unknown as Minimp3;
    wasm.decoder_init();
    return (frame: Uint8Array, output: Float32Array) => {
        wasm.decoder_set_mp3_data_size(frame.length);
        new Uint8Array(wasm.memory.buffer).set(
            frame,
            wasm.decoder_mp3_data_offset(),
        );
        // The decoder can report a full frame without writing any samples.
        new Int16Array(
            wasm.memory.buffer,
            wasm.decoder_pcm_data_offset(),
            output.length,
        ).fill(0);
        // A negative length means everything it was given.
        wasm.decoder_decode(-1);
        const samples = new Int16Array(
            wasm.memory.buffer,
            wasm.decoder_pcm_data_offset(),
            Math.min(wasm.decoder_pcm_data_size() / 2, output.length),
        );
        for (let index = 0; index < samples.length; index++)
            output[index] = samples[index] / 32_768;
    };
}
