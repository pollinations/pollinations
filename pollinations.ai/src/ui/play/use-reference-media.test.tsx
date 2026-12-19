import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import type { VideoReference } from "./connect-draft";
import { useReferenceMedia } from "./use-reference-media";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const file = (name: string) => new File(["x"], name, { type: "audio/mpeg" });

function render(initial: Parameters<typeof useReferenceMedia>[0] = {}) {
    const holder: {
        current: ReturnType<typeof useReferenceMedia> | null;
    } = { current: null };
    function Probe() {
        holder.current = useReferenceMedia(initial);
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    return () => {
        if (!holder.current) throw new Error("hook did not run");
        return holder.current;
    };
}

test("groups the reference queue by media", () => {
    const image = file("still.png");
    const audio = file("voice.mp3");
    const queue: VideoReference[] = [
        { id: "1", media: "image", file: image },
        { id: "2", media: "audio", file: audio },
    ];
    const hook = render({ queue });

    expect(hook().videoReferences).toEqual({
        image: [image],
        video: [],
        audio: [audio],
    });
});

test("appends new references with distinct ids", () => {
    const hook = render();
    const first = file("a.mp3");
    const second = file("b.mp3");

    act(() => hook().addReferences([first, second], "audio"));

    expect(hook().referenceQueue.map(({ file: f }) => f)).toEqual([
        first,
        second,
    ]);
    expect(new Set(hook().referenceQueue.map(({ id }) => id)).size).toBe(2);
});

test("keeps a frame pair in order and drops the second when the first clears", () => {
    const hook = render();
    const start = file("start.png");
    const end = file("end.png");

    act(() => hook().setFrameImage(0, [start]));
    act(() => hook().setFrameImage(1, [end]));
    expect(hook().referenceImages).toEqual([start, end]);

    act(() => hook().setFrameImage(0, []));
    expect(hook().referenceImages).toEqual([]);
});

test("restores a tab draft's inputs", () => {
    const hook = render();
    const image = file("still.png");
    const clip = file("clip.mp3");

    act(() =>
        hook().setInputs({
            images: [image],
            queue: [{ id: "1", media: "audio", file: clip }],
            audio: [clip],
        }),
    );

    expect(hook().referenceImages).toEqual([image]);
    expect(hook().audioFiles).toEqual([clip]);
    expect(hook().videoReferences.audio).toEqual([clip]);
});

test("forgets clip lengths once the clip is gone", () => {
    const hook = render();
    const kept = file("kept.mp3");
    const gone = file("gone.mp3");
    act(() => hook().setAudioFiles([kept, gone]));

    act(() => hook().rememberClipDuration(kept, 3));
    act(() => hook().rememberClipDuration(gone, 4));
    expect(hook().clipDurations.get(gone)).toBe(4);

    act(() => hook().setAudioFiles([kept]));
    expect([...hook().clipDurations]).toEqual([[kept, 3]]);
});
