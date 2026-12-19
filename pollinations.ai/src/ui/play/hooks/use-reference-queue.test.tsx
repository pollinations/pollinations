import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VideoReference } from "../connect-draft";
import { useReferenceQueue } from "./use-reference-queue";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
});

type Queue = ReturnType<typeof useReferenceQueue<"image" | "video" | "audio">>;

async function setup(initial?: {
    initialImages?: File[];
    initialQueue?: VideoReference[];
}) {
    const observed: Queue[] = [];
    function Probe() {
        observed.push(
            useReferenceQueue({
                media: ["image", "video", "audio"],
                ...initial,
            }),
        );
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return () => observed[observed.length - 1];
}

function clip(media: "image" | "video" | "audio", name: string) {
    return {
        id: name,
        media,
        file: new File(["x"], name),
    } as VideoReference;
}

describe("useReferenceQueue", () => {
    it("groups the queue by media kind", async () => {
        const latest = await setup({
            initialQueue: [clip("video", "a.mp4"), clip("audio", "b.mp3")],
        });
        expect(latest().videoReferences.video.map((f) => f.name)).toEqual([
            "a.mp4",
        ]);
        expect(latest().videoReferences.audio.map((f) => f.name)).toEqual([
            "b.mp3",
        ]);
        expect(latest().videoReferences.image).toEqual([]);
    });

    it("replaces and clears frame images by index", async () => {
        const first = new File(["1"], "first.png");
        const second = new File(["2"], "second.png");
        const latest = await setup({ initialImages: [first, second] });

        const replacement = new File(["3"], "third.png");
        await act(async () => latest().setFrameImage(0, [replacement]));
        expect(latest().referenceImages.map((f) => f.name)).toEqual([
            "third.png",
            "second.png",
        ]);

        // Clearing the first frame clears the pair.
        await act(async () => latest().setFrameImage(0, []));
        expect(latest().referenceImages).toEqual([]);
    });
});
