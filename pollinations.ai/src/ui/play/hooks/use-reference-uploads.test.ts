import { describe, expect, it } from "vitest";
import {
    groupReferenceQueue,
    pruneClipDurations,
    queuedReferences,
    withFrameImage,
} from "./use-reference-uploads";

const file = (name: string) => new File(["x"], name);

describe("groupReferenceQueue", () => {
    it("groups queued files by media in queue order", () => {
        const [a, b, c] = [file("a.png"), file("b.mp4"), file("c.png")];
        const grouped = groupReferenceQueue([
            { id: "1", media: "image", file: a },
            { id: "2", media: "video", file: b },
            { id: "3", media: "image", file: c },
        ]);
        expect(grouped.image).toEqual([a, c]);
        expect(grouped.video).toEqual([b]);
        expect(grouped.audio).toEqual([]);
    });
});

describe("queuedReferences", () => {
    it("tags each added file with its media and a fresh id", () => {
        let next = 0;
        const added = queuedReferences(
            "audio",
            [file("a.mp3"), file("b.mp3")],
            () => `id-${++next}`,
        );
        expect(added.map(({ id, media }) => [id, media])).toEqual([
            ["id-1", "audio"],
            ["id-2", "audio"],
        ]);
    });
});

describe("withFrameImage", () => {
    it("sets one frame and keeps the other", () => {
        const [first, last, next] = [file("1"), file("2"), file("3")];
        expect(withFrameImage([first, last], 1, [next])).toEqual([first, next]);
        expect(withFrameImage([first], 1, [last])).toEqual([first, last]);
    });

    it("clearing the first frame clears the last frame too", () => {
        const [first, last] = [file("1"), file("2")];
        expect(withFrameImage([first, last], 0, [])).toEqual([]);
        expect(withFrameImage([first, last], 1, [])).toEqual([first]);
    });
});

describe("pruneClipDurations", () => {
    it("forgets lengths of clips no longer selected", () => {
        const [a, b] = [file("a.mp3"), file("b.mp3")];
        const durations = new Map<File, number | null>([
            [a, 3],
            [b, null],
        ]);
        expect([...pruneClipDurations(durations, [b])]).toEqual([[b, null]]);
        expect(pruneClipDurations(durations, []).size).toBe(0);
    });
});
