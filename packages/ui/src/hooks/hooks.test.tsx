import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    createRunStore,
    reconnect,
    useAudioLevel,
    useClipDurations,
    useCopyToClipboard,
    useElapsedSeconds,
    useFileField,
    useHideOnScroll,
    useImageThumbnail,
    useLinkedParams,
    useMediaPlayback,
    useMediaQueue,
    useMediaRecorder,
    useModelOptions,
    useObjectUrl,
    useOnline,
    useOnTabVisible,
    useRun,
    useScrollLock,
    useStreamPreview,
    useVideoControls,
} from "./index.ts";

let renderer: ReactTestRenderer | undefined;

/** Renders a hook; `current` is what its latest render returned. */
async function renderHook<T>(use: () => T) {
    const result = {} as { current: T };
    function Probe() {
        result.current = use();
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return result;
}

const unmount = () => act(async () => renderer?.unmount());

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", globalThis);
});

afterEach(async () => {
    await unmount();
    renderer = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/** A document that records listeners, with a settable visibility. */
function stubDocument() {
    const listeners = new Set<() => void>();
    const document = {
        visibilityState: "visible",
        body: { style: { overflow: "auto" } },
        documentElement: { style: { overflow: "" } },
        addEventListener: (_: string, listener: () => void) =>
            listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) =>
            listeners.delete(listener),
    };
    vi.stubGlobal("document", document);
    return {
        document,
        show(state: "visible" | "hidden") {
            document.visibilityState = state;
            for (const listener of [...listeners]) listener();
        },
    };
}

const file = (name: string, type: string, size = 3) =>
    new File(["x".repeat(size)], name, { type });

describe("useFileField", () => {
    it("adds what fits, reports the rest and removes by index", async () => {
        const onChange = vi.fn();
        const onReject = vi.fn();
        const kept = file("a.png", "image/png");
        const field = await renderHook(() =>
            useFileField({
                value: [kept],
                onChange,
                onReject,
                accept: "image/*",
                maxFiles: 2,
                maxSizeBytes: 10,
            }),
        );
        const added = file("b.png", "image/png");
        await act(async () =>
            field.current.add([added, file("c.txt", "text/plain")]),
        );
        expect(onChange).toHaveBeenLastCalledWith([kept, added]);
        expect(field.current.rejected.map((item) => item.reason)).toEqual([
            "type",
        ]);
        expect(onReject).toHaveBeenCalledWith(field.current.rejected);

        field.current.remove(0);
        expect(onChange).toHaveBeenLastCalledWith([]);
    });

    it("ignores drops while disabled but still stops the navigation", async () => {
        const onChange = vi.fn();
        const field = await renderHook(() =>
            useFileField({
                value: [],
                onChange,
                maxFiles: 1,
                maxSizeBytes: 10,
                disabled: true,
            }),
        );
        const event = {
            preventDefault: vi.fn(),
            dataTransfer: { files: [file("a.png", "image/png")] },
        };
        field.current.dropProps.onDrop(event as never);
        expect(event.preventDefault).toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();
    });
});

it("useModelOptions keeps one category in id order", async () => {
    const models = [
        { name: "b", category: "text" },
        { name: "z", category: "image" },
        { id: "a", name: "A", category: "text" },
    ];
    const result = await renderHook(() => useModelOptions(models, "text", "z"));
    expect(result.current.options.map((model) => model.name)).toEqual([
        "A",
        "b",
    ]);
    // The selected model is found even outside the shown category.
    expect(result.current.selected?.name).toBe("z");
});

describe("reconnect", () => {
    const dropped = () => new TypeError("Failed to fetch");

    it("resends after a dropped connection and says which try is next", async () => {
        vi.useFakeTimers();
        stubDocument();
        const send = vi
            .fn()
            .mockRejectedValueOnce(dropped())
            .mockResolvedValue("done");
        const onRetry = vi.fn();
        const pending = reconnect(send, { onRetry });
        await vi.advanceTimersByTimeAsync(2000);
        await expect(pending).resolves.toBe("done");
        expect(send).toHaveBeenCalledTimes(2);
        expect(onRetry).toHaveBeenCalledWith(2, 3);
    });

    it("gives up after the last try and never resends an HTTP error", async () => {
        vi.useFakeTimers();
        stubDocument();
        const send = vi.fn().mockRejectedValue(dropped());
        const failed = expect(reconnect(send, { attempts: 2 })).rejects.toThrow(
            "Failed to fetch",
        );
        await vi.advanceTimersByTimeAsync(2000);
        await failed;
        expect(send).toHaveBeenCalledTimes(2);

        const refused = vi.fn().mockRejectedValue(new Error("402"));
        await expect(reconnect(refused)).rejects.toThrow("402");
        expect(refused).toHaveBeenCalledTimes(1);
    });
});

describe("useCopyToClipboard", () => {
    it("copies, then resets after the delay", async () => {
        vi.useFakeTimers();
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });
        const clipboard = await renderHook(() =>
            useCopyToClipboard({ resetAfterMs: 50 }),
        );
        await act(() => clipboard.current.copy(() => "hello"));
        expect(writeText).toHaveBeenCalledWith("hello");
        expect(clipboard.current.copied).toBe(true);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
        });
        expect(clipboard.current.copied).toBe(false);
    });

    it("reports a refused write", async () => {
        const refused = new Error("denied");
        vi.stubGlobal("navigator", {
            clipboard: { writeText: vi.fn().mockRejectedValue(refused) },
        });
        const onError = vi.fn();
        const clipboard = await renderHook(() =>
            useCopyToClipboard({ onError }),
        );
        await act(() => clipboard.current.copy("hello"));
        expect(onError).toHaveBeenCalledWith(refused);
        expect(clipboard.current.copied).toBe(false);
    });
});

it("useHideOnScroll hides going down and shows going up", async () => {
    const listeners: (() => void)[] = [];
    vi.stubGlobal("scrollY", 0);
    vi.stubGlobal("addEventListener", (_: string, run: () => void) =>
        listeners.push(run),
    );
    vi.stubGlobal("removeEventListener", () => {});
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
        queueMicrotask(run);
        return 1;
    });
    const header = await renderHook(() => useHideOnScroll());
    const scrollTo = (top: number) =>
        act(async () => {
            vi.stubGlobal("scrollY", top);
            for (const run of listeners) run();
        });
    await scrollTo(200);
    expect(header.current.hidden).toBe(true);
    await scrollTo(150);
    expect(header.current.hidden).toBe(false);
    await scrollTo(300);
    await act(async () => header.current.show());
    expect(header.current.hidden).toBe(false);
});

it("useOnTabVisible calls only when the tab comes back", async () => {
    const tab = stubDocument();
    const onVisible = vi.fn();
    await renderHook(() => useOnTabVisible(onVisible));
    tab.show("hidden");
    expect(onVisible).not.toHaveBeenCalled();
    tab.show("visible");
    expect(onVisible).toHaveBeenCalledTimes(1);
    await unmount();
    tab.show("visible");
    expect(onVisible).toHaveBeenCalledTimes(1);
});

it("useScrollLock restores the previous overflow", async () => {
    const { document } = stubDocument();
    await renderHook(() => useScrollLock());
    expect(document.body.style.overflow).toBe("hidden");
    await unmount();
    expect(document.body.style.overflow).toBe("auto");
});

it("useOnline follows the browser's connection", async () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("addEventListener", (type: string, run: () => void) =>
        listeners.set(type, run),
    );
    vi.stubGlobal("removeEventListener", () => {});
    const online = await renderHook(() => useOnline());
    expect(online.current).toBe(true);
    await act(async () => {
        vi.stubGlobal("navigator", { onLine: false });
        listeners.get("offline")?.();
    });
    expect(online.current).toBe(false);
});

it("useMediaPlayback toggles and rewinds on stop", async () => {
    const element = {
        paused: true,
        ended: false,
        currentTime: 4,
        readyState: 4,
        play: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
    };
    const onDuration = vi.fn();
    const player = await renderHook(() =>
        useMediaPlayback({ src: "clip.wav", onDuration }),
    );
    player.current.mediaProps.ref(element as never);
    player.current.toggle();
    expect(element.play).toHaveBeenCalled();
    await act(async () => {
        player.current.mediaProps.onDurationChange({
            currentTarget: { duration: 12 },
        } as never);
        player.current.mediaProps.onPause({ currentTarget: element } as never);
    });
    expect(player.current.duration).toBe(12);
    expect(onDuration).toHaveBeenCalledWith(12);
    expect(element.currentTime).toBe(0);
});

it("useVideoControls seeks the video and tracks it", async () => {
    const element = { paused: true, currentTime: 0, play: vi.fn() };
    element.play.mockResolvedValue(undefined);
    const video = await renderHook(() => useVideoControls());
    video.current.videoProps.ref.current = element as never;
    await act(async () => video.current.seek(3));
    expect(element.currentTime).toBe(3);
    expect(video.current.position).toBe(3);
    video.current.toggle();
    expect(element.play).toHaveBeenCalled();
});

describe("useMediaRecorder", () => {
    const track = { stop: vi.fn() };
    const stream = { getTracks: () => [track] };

    class FakeRecorder {
        static isTypeSupported = () => true;
        state = "inactive";
        mimeType = "video/mp4";
        stream = stream;
        ondataavailable?: (event: { data: Blob }) => void;
        onstop?: () => Promise<void>;
        start() {
            this.state = "recording";
        }
        stop() {
            this.state = "inactive";
            this.ondataavailable?.({ data: new Blob(["clip"]) });
            void this.onstop?.();
        }
    }

    function stubCapture(getUserMedia: () => Promise<unknown>) {
        vi.stubGlobal("MediaRecorder", FakeRecorder);
        vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    }

    it("records a file and frees the camera", async () => {
        stubCapture(async () => stream);
        const onRecord = vi.fn();
        const onBusyChange = vi.fn();
        const recorder = await renderHook(() =>
            useMediaRecorder({
                video: true,
                maxBytes: 100,
                onRecord,
                onBusyChange,
            }),
        );
        expect(recorder.current.available).toBe(true);
        await act(() => recorder.current.start());
        expect(recorder.current.status).toBe("recording");
        await act(async () => recorder.current.stop());
        expect(onRecord.mock.calls[0][0].name).toMatch(/\.mp4$/);
        expect(track.stop).toHaveBeenCalled();
        expect(recorder.current.status).toBe("idle");
        expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
    });

    it("explains a refused permission", async () => {
        stubCapture(async () => {
            throw new DOMException("no", "NotAllowedError");
        });
        const recorder = await renderHook(() =>
            useMediaRecorder({ video: true, maxBytes: 100, onRecord: vi.fn() }),
        );
        await act(() => recorder.current.start());
        expect(recorder.current.error).toContain("access was denied");
        expect(recorder.current.status).toBe("idle");
    });
});

it("useElapsedSeconds counts whole seconds", async () => {
    vi.useFakeTimers();
    const startedAt = performance.now();
    const seconds = await renderHook(() => useElapsedSeconds(startedAt));
    await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
    });
    expect(seconds.current).toBe(2);
});

it("useAudioLevel stays off when motion is reduced", async () => {
    const context = vi.fn();
    vi.stubGlobal("AudioContext", context);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await renderHook(() => useAudioLevel({} as never, { current: null }));
    expect(context).not.toHaveBeenCalled();
});

it("useStreamPreview attaches the stream and detaches it", async () => {
    const element = { srcObject: null as unknown };
    const ref = { current: element as never };
    const stream = {} as MediaStream;
    await renderHook(() => useStreamPreview(stream, ref));
    expect(element.srcObject).toBe(stream);
    await unmount();
    expect(element.srcObject).toBe(null);
});

it("useObjectUrl revokes the URL it made", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const clip = file("a.wav", "audio/wav");
    const url = await renderHook(() => useObjectUrl(clip));
    const made = url.current;
    expect(made).toMatch(/^blob:/);
    await unmount();
    expect(revoke).toHaveBeenCalledWith(made);
    revoke.mockRestore();
});

it("useImageThumbnail skips files it cannot draw", async () => {
    const svg = file("a.svg", "image/svg+xml");
    const thumbnail = await renderHook(() => useImageThumbnail(svg));
    expect(thumbnail.current.canPreview).toBe(false);
});

it("useRun shows the run, its retry note and its result", async () => {
    vi.useFakeTimers();
    stubDocument();
    const store = createRunStore<{ type: string }>();
    const send = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValue({ type: "image" });
    const run = await renderHook(() => useRun(store));
    let pending: Promise<void> | undefined;
    await act(async () => {
        pending = run.current.run("image", (reconnect) => reconnect(send), {
            retryNotice: (attempt, total) => `${attempt}/${total}`,
        });
    });
    expect(run.current.isRunning).toBe(true);
    expect(run.current.notice).toBe("2/3");
    await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
        await pending;
    });
    expect(run.current.result).toEqual({ type: "image" });
    expect(run.current.isRunning).toBe(false);
    expect(run.current.notice).toBe(null);
});

it("useRun keeps the last result when a run fails", async () => {
    const store = createRunStore<{ type: string }>();
    store.set({ result: { type: "old" } });
    const run = await renderHook(() => useRun(store));
    await act(() =>
        run.current.run("image", async () => {
            throw new Error("Out of Pollen");
        }),
    );
    expect(run.current.error).toBe("Out of Pollen");
    expect(run.current.result).toEqual({ type: "old" });
});

it("useMediaQueue keeps order across kinds and removes one file", async () => {
    const kinds = ["image", "audio"] as const;
    const media = await renderHook(() => useMediaQueue(kinds));
    const first = file("a.wav", "audio/wav");
    const second = file("b.png", "image/png");
    await act(async () => media.current.add("audio", [first]));
    await act(async () => media.current.add("image", [second]));
    expect(media.current.queue.map((item) => item.file)).toEqual([
        first,
        second,
    ]);
    expect(media.current.byMedia).toEqual({
        image: [second],
        audio: [first],
    });
    await act(async () => media.current.remove(media.current.queue[0]));
    expect(media.current.byMedia.audio).toEqual([]);
});

it("useClipDurations forgets clips that are no longer selected", async () => {
    const clip = file("a.wav", "audio/wav");
    let selected = [clip];
    const durations = await renderHook(() => useClipDurations(selected));
    await act(async () => durations.current.remember(clip, 4));
    expect(durations.current.durations.get(clip)).toBe(4);
    selected = [];
    await act(async () => durations.current.remember(file("b", ""), 1));
    expect(durations.current.durations.has(clip)).toBe(false);
});

it("useLinkedParams prefers the link over remembered inputs", async () => {
    type Params = { prompt?: string; model?: string };
    const keys = ["prompt", "model"] as const;
    const linked = await renderHook(() =>
        useLinkedParams<Params>(keys, { model: "a" }, { prompt: "old" }),
    );
    expect(linked.current.params).toEqual({ model: "a", prompt: undefined });
    await unmount();
    const bare = await renderHook(() =>
        useLinkedParams<Params>(keys, {}, { prompt: "old" }),
    );
    expect(bare.current.params).toEqual({ prompt: "old" });
    await act(async () => bare.current.setParam("model", "b"));
    expect(bare.current.params).toEqual({ prompt: "old", model: "b" });
});
