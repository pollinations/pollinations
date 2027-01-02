import { z } from "zod";

const srtTime = /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/;
const vttTime = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;
const cueTiming = /^([ \t]*)(\S+)([ \t]+-->[ \t]+)(\S+)([ \t].*)?$/;

function shiftTime(value, offset, vtt, line) {
    const match = (vtt ? vttTime : srtTime).exec(value);
    if (!match) throw new Error(`Invalid timestamp on line ${line}.`);
    const [, hours = "", minutes, seconds, fraction] = match;
    const original =
        Number(hours) * 3600000 +
        Number(minutes) * 60000 +
        Number(seconds) * 1000 +
        Number(fraction);
    const ms = original + offset;
    if (!Number.isSafeInteger(original) || !Number.isSafeInteger(ms))
        throw new Error(`Timestamp out of range on line ${line}.`);
    if (ms < 0)
        throw new Error(
            `Offset moves a timestamp before zero on line ${line}.`,
        );

    // Elapsed time can exceed 24 hours. Keep WebVTT's short form when possible.
    const h = Math.floor(ms / 3600000);
    const hh =
        hours || h
            ? `${String(h).padStart(Math.max(2, hours.length), "0")}:`
            : "";
    const mm = String(Math.floor(ms / 60000) % 60).padStart(2, "0");
    const ss = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
    const fff = String(ms % 1000).padStart(3, "0");
    return { ms, label: `${hh}${mm}:${ss}${vtt ? "." : ","}${fff}` };
}

function shiftSubtitles({ text, offset_ms }) {
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    // Keep each line ending in its own slot, including mixed CRLF/LF files.
    const lines = text.slice(bom.length).split(/(\r\n?|\n)/);
    const vtt = /^WEBVTT(?:[ \t]|$)/.test(lines[0]);
    const timestamp = vtt ? vttTime : srtTime;
    let cueCount = 0;
    for (let i = 0; i < lines.length; i += 2) {
        if (!lines[i].trim()) continue;
        const first = i;
        while (i < lines.length && lines[i].trim()) i += 2;
        if (vtt && first === 0) {
            if (lines.slice(0, i).some((s) => s.includes("-->")))
                throw new Error(
                    "Separate the WebVTT header from cues with a blank line.",
                );
            continue;
        }
        if (
            vtt &&
            (/^NOTE(?:[ \t]|$)/.test(lines[first]) ||
                (/^(STYLE|REGION)[ \t]*$/.test(lines[first]) &&
                    !lines[first + 2]?.includes("-->")))
        ) {
            // WebVTT forbids an arrow here, so a cue has run into this block.
            if (lines.slice(first, i).some((s) => s.includes("-->")))
                throw new Error(
                    `Missing blank line after the block on line ${first / 2 + 1}.`,
                );
            continue;
        }

        // A timing line is either first in a block or follows one cue identifier.
        const index = lines[first].includes("-->") ? first : first + 2;
        const line = index / 2 + 1;
        const timing = index < i && cueTiming.exec(lines[index]);
        if (
            !timing ||
            (!vtt && index !== first && !/^\d+$/.test(lines[first].trim()))
        )
            throw new Error(`Invalid subtitle cue at line ${first / 2 + 1}.`);
        const [, indent, from, arrow, to, settings = ""] = timing;
        const start = shiftTime(from, offset_ms, vtt, line);
        const end = shiftTime(to, offset_ms, vtt, line);
        if (end.ms <= start.ms)
            throw new Error(`Cue must end after it starts on line ${line}.`);
        lines[index] = indent + start.label + arrow + end.label + settings;
        cueCount++;

        // WebVTT can also time individual words inside a cue.
        let previous = start.ms;
        for (let j = index + 2; j < i; j += 2) {
            const next = cueTiming.exec(lines[j]);
            if (next && timestamp.test(next[2]) && timestamp.test(next[4]))
                throw new Error(
                    `Missing blank line before cue on line ${j / 2 + 1}.`,
                );
            if (!vtt) continue;
            lines[j] = lines[j].replace(
                /<((?:\d{2,}:)?\d\d:\d\d\.\d{3})>/g,
                (_, value) => {
                    const word = shiftTime(value, offset_ms, true, j / 2 + 1);
                    if (word.ms <= previous || word.ms >= end.ms)
                        throw new Error(
                            `Invalid word timing on line ${j / 2 + 1}.`,
                        );
                    previous = word.ms;
                    return `<${word.label}>`;
                },
            );
        }
    }
    if (!cueCount) throw new Error("No SRT or WebVTT cues found.");
    return {
        format: vtt ? "vtt" : "srt",
        cueCount,
        text: bom + lines.join(""),
    };
}

export const subtitleTools = [
    [
        "subtitle_shift",
        "Resync SRT or WebVTT subtitles after an edit. Shifts every cue and WebVTT word timestamp without changing text, settings or line endings. Returns format, cueCount and the shifted text. Rejects negative timestamps instead of dropping cues.",
        {
            text: z
                .string()
                .min(1)
                .max(100000)
                .describe(
                    "SRT or WebVTT content, including the WEBVTT header for VTT.",
                ),
            offset_ms: z
                .number()
                .int()
                .describe(
                    "Signed offset in milliseconds. Positive delays subtitles, negative advances them.",
                ),
        },
        shiftSubtitles,
    ],
];
