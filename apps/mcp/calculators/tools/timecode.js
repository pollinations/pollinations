import { z } from "zod";

function convert({ rate, position, drop_frame }) {
    const [numerator, denominator = 1] = rate.split("/").map(Number);
    const fps = Math.round(numerator / denominator);
    const parsing = typeof position === "string";
    const drop = parsing ? position.includes(";") : drop_frame;
    if (drop && rate !== "30000/1001" && rate !== "60000/1001")
        throw new Error("Drop-frame requires 30000/1001 or 60000/1001.");
    if (parsing && drop_frame !== undefined && drop !== drop_frame)
        throw new Error("drop_frame disagrees with the timecode separator.");

    // Drop-frame skips labels, never video frames. Each ten-minute block
    // starts with a full minute, then nine minutes missing two or four labels.
    const skip = drop ? fps / 15 : 0;
    const block = fps * 600 - 9 * skip;
    if (parsing) {
        const [h, m, s, f] = position.split(/[:;]/).map(Number);
        if (f >= fps || (m % 10 !== 0 && s === 0 && f < skip))
            throw new Error("That frame label does not exist at this rate.");
        const minutes = h * 60 + m;
        const frame =
            (minutes * 60 + s) * fps +
            f -
            skip * (minutes - Math.floor(minutes / 10));
        return {
            frame,
            timecode: position,
            seconds: (frame * denominator) / numerator,
        };
    }

    if (position >= block * 144)
        throw new Error("Frame must be within one timecode day.");
    const within = position % block;
    const shortMinutes = Math.max(
        0,
        Math.floor((within - skip) / (fps * 60 - skip)),
    );
    const label =
        position + skip * (9 * Math.floor(position / block) + shortMinutes);
    const whole = Math.floor(label / fps);
    const pad = (value) => String(value).padStart(2, "0");
    const clock = [
        Math.floor(whole / 3600),
        Math.floor(whole / 60) % 60,
        whole % 60,
    ]
        .map(pad)
        .join(":");
    return {
        frame: position,
        timecode: clock + (drop ? ";" : ":") + pad(label % fps),
        seconds: (position * denominator) / numerator,
    };
}

export const timecodeTools = [
    [
        "video_timecode",
        "Convert a zero-based video frame or HH:MM:SS:FF timecode to a frame, timecode and elapsed seconds. Use a constant frame rate. For drop-frame use HH:MM:SS;FF or set drop_frame on frame input. Stops before 24 hours of timecode.",
        {
            rate: z.enum([
                "24",
                "25",
                "30",
                "50",
                "60",
                "24000/1001",
                "30000/1001",
                "60000/1001",
            ]),
            position: z.union([
                z.number().int().nonnegative(),
                z
                    .string()
                    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d[:;]\d{2}$/),
            ]),
            drop_frame: z.boolean().optional(),
        },
        convert,
    ],
];
