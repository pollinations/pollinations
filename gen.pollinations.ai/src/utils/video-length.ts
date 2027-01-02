import {
    CustomSource,
    EncodedPacketSink,
    Input,
    MP4,
    QTFF,
    WEBM,
} from "mediabunny";

type Read = (start: number, end: number) => Promise<Uint8Array>;

const CHUNK = 1024 * 1024;
/** The sample tables of five minutes at 240 frames per second need under 3 MB. */
const MAX_INDEX = 8 * CHUNK;
const MAX_PACKETS = 500_000;
/** The fastest slow-motion phones record. */
const MAX_FRAME_RATE = 240;
/** Audio priming and rounding make honest lengths differ by less than this. */
const TOLERANCE_SECONDS = 1;

/**
 * Seconds from the first to the last frame or sound of any track, read from
 * every packet: the length a header states can be wrong. Throws when the file
 * is not one complete video, or when its samples, edits, or AAC or Opus sound
 * imply another length.
 *
 * Not detected, as it takes decoding: several AAC frames packed into one
 * sample, HE-AAC (which can hold twice the sound counted here), speeded-up
 * sound in other codecs, and frames speeded up to at most 240 a second
 * without AAC or Opus sound.
 */
export async function videoSeconds(read: Read, size: number): Promise<number> {
    let chunk: Uint8Array = new Uint8Array();
    let chunkStart = 0;
    const bytes: Read = async (start, end) => {
        if (start < chunkStart || end > chunkStart + chunk.length) {
            if (end > size || end - start > MAX_INDEX)
                throw new Error("The file structure is broken");
            chunk = await read(
                start,
                Math.min(size, Math.max(end, start + CHUNK)),
            );
            chunkStart = start;
        }
        return chunk.subarray(start - chunkStart, end - chunkStart);
    };
    const isWebm = view(await bytes(0, 4)).getUint32(0) === EBML;
    const stated = await (isWebm ? readWebm : readMp4)(bytes, size);

    const input = new Input({
        formats: [MP4, QTFF, WEBM],
        source: new CustomSource({
            getSize: () => size,
            read,
            prefetchProfile: "network",
            maxCacheSize: CHUNK,
        }),
    });
    try {
        if (!(await input.getPrimaryVideoTrack())) throw new Error("No video");
        let first = Number.POSITIVE_INFINITY;
        let last = 0;
        let packets = 0;
        let longest = stated.longest;
        for (const track of await input.getTracks()) {
            const isOpus = track.codec === "opus";
            const isAac = track.isAudioTrack() && track.codec === "aac";
            const from = packets;
            let shown = 0;
            let decoded = 0;
            for await (const packet of new EncodedPacketSink(track).packets(
                undefined,
                undefined,
                { metadataOnly: !isOpus },
            )) {
                if (++packets > MAX_PACKETS)
                    throw new Error("Too many packets");
                first = Math.min(first, packet.timestamp);
                last = Math.max(last, packet.timestamp + packet.duration);
                shown += packet.duration;
                if (isOpus) decoded += opusSeconds(packet.data);
                if (isAac) decoded += 1024 / track.sampleRate;
            }
            longest = Math.max(longest, shown, decoded);
            // One frame more, as rounded times can make the last one short.
            if (
                track.isVideoTrack() &&
                packets - from > shown * MAX_FRAME_RATE * 1.01 + 1
            )
                throw new Error("Too many frames");
            const table = stated.tracks.get(track.id);
            stated.tracks.delete(track.id);
            // PCM packets hold many samples each: compare their time instead.
            if (table && track.codec?.startsWith("pcm-"))
                longest = Math.max(longest, table.units / table.scale);
            else if (table && packets - from < table.timed)
                throw new Error("Unreadable samples");
        }
        // Tracks that are neither video nor sound, such as timecodes.
        for (const { units, scale } of stated.tracks.values())
            longest = Math.max(longest, units / scale);
        const seconds = last - Math.max(0, first);
        if (!(seconds > 0 && Number.isFinite(seconds)))
            throw new Error("No length");
        if (packets < stated.packets) throw new Error("Unreadable packets");
        // Written so that a length that is not a number is refused too.
        const agrees =
            longest <= seconds + TOLERANCE_SECONDS &&
            stated.played >= seconds - TOLERANCE_SECONDS;
        if (!agrees)
            throw new Error(
                `Lengths of ${seconds}, ${longest} and ${stated.played} seconds`,
            );
        return seconds;
    } finally {
        input.dispose();
    }
}

const view = (data: Uint8Array) =>
    new DataView(data.buffer, data.byteOffset, data.byteLength);

/** The length of an Opus packet, from its first bytes (RFC 6716, 3.1). */
function opusSeconds([toc = 0, count = 0]: Uint8Array): number {
    const config = toc >> 3;
    const ms =
        config < 12
            ? [10, 20, 40, 60][config & 3]
            : config < 16
              ? [10, 20][config & 1]
              : [2.5, 5, 10, 20][config & 3];
    return (ms * [1, 2, 2, count & 63][toc & 3]) / 1000;
}

const MP4_PARENTS = ["trak", "mdia", "minf", "stbl", "edts", "mvex", "traf"];

type Track = {
    scale: number;
    units: number;
    timed: number;
    sized: number;
    /** Where the edit list ends, in the movie's time scale. */
    played: number;
};

/** The samples of each track, and the longest and last edits. */
async function readMp4(bytes: Read, size: number) {
    const tracks = new Map<number, Track>();
    const defaults = new Map<number, number>();
    let track: Track | undefined;
    let defaultUnits = 0;
    let movieScale = Number.POSITIVE_INFINITY;
    let edits = 0;
    const visit = (type: string, data: DataView) => {
        const wide = data.byteLength > 0 && data.getUint8(0) === 1;
        const flags = data.byteLength > 3 ? data.getUint32(0) & 0xffffff : 0;
        const count = data.byteLength > 7 ? data.getUint32(4) : 0;
        if (type === "mvhd")
            movieScale = Math.min(movieScale, data.getUint32(wide ? 20 : 12));
        if (type === "trex") defaults.set(count, data.getUint32(12));
        if (type === "trak") track = undefined;
        if (type === "tkhd") {
            const id = data.getUint32(wide ? 20 : 12);
            if (track || tracks.has(id)) throw new Error("Repeated track");
            track = {
                scale: Infinity,
                units: 0,
                timed: 0,
                sized: 0,
                played: 0,
            };
            tracks.set(id, track);
        }
        if (type === "tfhd") {
            track = tracks.get(count);
            const skipped = (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
            defaultUnits =
                flags & 8
                    ? data.getUint32(8 + skipped)
                    : (defaults.get(count) ?? 0);
        }
        if (type === "elst") {
            let units = 0;
            for (let i = 0; i < count; i++) {
                const entry = 8 + i * (wide ? 20 : 12);
                const length = wide
                    ? Number(data.getBigUint64(entry))
                    : data.getUint32(entry);
                const isGap = data.getInt32(entry + (wide ? 8 : 4)) === -1;
                if (!isGap) units += length;
                if (track) track.played += length;
            }
            edits = Math.max(edits, units);
        }
        if (!["mdhd", "stsz", "stz2", "stts", "trun"].includes(type)) return;
        if (!track) throw new Error("Unknown track");
        if (type === "mdhd") {
            const scale = data.getInt32(wide ? 20 : 12);
            // Some players read these as negative.
            if (scale < 0) throw new Error("Unclear time scale");
            track.scale = Math.min(track.scale, scale);
        }
        if (type === "stsz" || type === "stz2")
            track.sized += data.getUint32(8);
        if (type === "stts")
            for (let i = 0; i < count; i++) {
                const samples = data.getUint32(8 + i * 8);
                track.timed += samples;
                track.units += samples * data.getUint32(12 + i * 8);
            }
        if (type === "trun") {
            track.timed += count;
            track.sized += count;
            if (!(flags & 0x100)) {
                track.units += count * defaultUnits;
                return;
            }
            const first = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
            const fields = [0x100, 0x200, 0x400, 0x800];
            const width = 4 * fields.filter((field) => flags & field).length;
            for (let i = 0; i < count; i++)
                track.units += data.getUint32(first + i * width);
        }
    };

    let hasIndex = false;
    for (let at = 0; at < size; ) {
        const head = view(await bytes(at, Math.min(size, at + 16)));
        const box = readBox(head, 0, size - at);
        if (box.type === "moov" || box.type === "moof") {
            // Players disagree on which of two indexes counts, and on
            // fragments that the index does not announce.
            if (box.type === "moov" ? hasIndex : !defaults.size)
                throw new Error("Unclear index");
            hasIndex = true;
            walkBoxes(view(await bytes(at + box.start, at + box.end)), visit);
        }
        at += box.end;
    }
    let played = 0;
    for (const track of tracks.values()) {
        if (track.timed !== track.sized) throw new Error("Untimed samples");
        // Without edits, or with one of no length, all of the track plays.
        played = Math.max(played, (track.played || Infinity) / movieScale);
    }
    return { longest: edits / movieScale, played, packets: 0, tracks };
}

function walkBoxes(
    data: DataView,
    visit: (type: string, content: DataView) => void,
) {
    for (let at = 0; at < data.byteLength; ) {
        const box = readBox(data, at, data.byteLength - at);
        const content = new DataView(
            data.buffer,
            data.byteOffset + at + box.start,
            box.end - box.start,
        );
        visit(box.type, content);
        if (MP4_PARENTS.includes(box.type)) walkBoxes(content, visit);
        at += box.end;
    }
}

function readBox(data: DataView, at: number, left: number) {
    const type = String.fromCharCode(
        ...[4, 5, 6, 7].map((offset) => data.getUint8(at + offset)),
    );
    const short = data.getUint32(at);
    const start = short === 1 ? 16 : 8;
    let end = short === 1 ? Number(data.getBigUint64(at + 8)) : short;
    // The media may state no size and run to the end of the file.
    if (short === 0 && type === "mdat") end = left;
    if (end < start || end > left) throw new Error("Broken box");
    return { type, start, end };
}

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const TRACK = 0xae;
const CLUSTER = 0x1f43b675;
const TIME_SCALE = 0x2ad7b1;
const TRACK_TIME_SCALE = 0x23314f;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;

const bigEndian = (data: Uint8Array) =>
    data.reduce((value, byte) => value * 256 + byte, 0);

/** The packets in all clusters. WebM has no table of lengths. */
async function readWebm(bytes: Read, size: number) {
    const seen = new Set<number>();
    let packets = 0;
    for (let at = 0; at < size; ) {
        const head = await bytes(at, Math.min(size, at + 12));
        const idLength = Math.clz32(head[0]) - 23;
        const start = idLength + Math.clz32(head[idLength]) - 23;
        if (idLength > 4 || start - idLength > 8 || start > head.length)
            throw new Error("Broken element");
        const id = bigEndian(head.subarray(0, idLength));
        // Without the marker bit in front.
        const length =
            (head[idLength] & (0xff >> (start - idLength))) *
                256 ** (start - idLength - 1) +
            bigEndian(head.subarray(idLength + 1, start));
        // Players disagree on which of two headers counts.
        if ([EBML, SEGMENT, INFO, TRACKS, TIME_SCALE].includes(id)) {
            if (seen.has(id)) throw new Error("Repeated element");
            seen.add(id);
        }
        if (id === TRACK_TIME_SCALE) throw new Error("Rescaled track");
        if (id === CLUSTER && !(seen.has(INFO) && seen.has(TRACKS)))
            throw new Error("Late header");
        if (id === SIMPLE_BLOCK || id === BLOCK_GROUP) packets++;

        at += start;
        if ([SEGMENT, INFO, TRACKS, TRACK, CLUSTER].includes(id)) continue;
        const isUnknown = length === 2 ** (7 * (start - idLength)) - 1;
        if (isUnknown || length > size - at) throw new Error("Broken element");
        at += length;
    }
    return {
        longest: 0,
        played: Infinity,
        packets,
        tracks: new Map<number, Track>(),
    };
}
