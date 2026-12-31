import type { Pollinations } from "@pollinations/sdk";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconnect } from "./reconnect";
import { createRunStore } from "./run-store";
import { useClipDurations } from "./use-clip-durations";
import { useLinkedParams } from "./use-linked-params";
import { useMediaQueue } from "./use-media-queue";
import {
    useReferenceImagePaste,
    useReferenceUploads,
} from "./use-reference-uploads";
import { useRun } from "./use-run";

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

        const once = vi.fn().mockRejectedValue(dropped());
        await expect(reconnect(once, { attempts: 0 })).rejects.toThrow(
            "Failed to fetch",
        );
        expect(once).toHaveBeenCalledTimes(1);

        const refused = vi.fn().mockRejectedValue(new Error("402"));
        await expect(reconnect(refused)).rejects.toThrow("402");
        expect(refused).toHaveBeenCalledTimes(1);
    });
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

it("useReferenceUploads uploads a file once and retries a failure", async () => {
    const upload = vi
        .fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue({ url: "https://media.example/a" });
    const client = { upload } as unknown as Pollinations;
    const uploads = await renderHook(() => useReferenceUploads(client));
    const clip = new File(["a"], "a.wav");

    await expect(uploads.current.upload(clip)).rejects.toThrow("offline");
    await expect(uploads.current.upload(clip)).resolves.toBe(
        "https://media.example/a",
    );
    await uploads.current.upload(clip);
    expect(upload).toHaveBeenCalledTimes(2);
});

it("useReferenceUploads rejects while signed out", async () => {
    const uploads = await renderHook(() => useReferenceUploads(null));
    await expect(uploads.current.upload(new File([], "a"))).rejects.toThrow(
        "Connect",
    );
});

describe("pasting reference images into the prompt", () => {
    const image = new File(["png"], "paste.png", { type: "image/png" });
    const text = new File(["text"], "note.txt", { type: "text/plain" });
    const options = () => ({
        accept: "image/*",
        maxFiles: 2,
        maxSizeBytes: 4,
        value: [image],
        onChange: vi.fn(),
        onReject: vi.fn(),
    });

    it("appends only images and respects the remaining slots", async () => {
        const props = options();
        const paste = await renderHook(() => useReferenceImagePaste(props));
        const other = new File([], "two.jpg", { type: "image/jpeg" });
        await act(async () => {
            expect(paste.current([text, other, image])).toBe(true);
        });
        expect(props.onChange).toHaveBeenCalledWith([image, other]);
        expect(props.onReject).toHaveBeenCalledWith([
            { file: image, reason: "count" },
        ]);
    });

    it("keeps oversized images out of the preview queue", async () => {
        const props = options();
        const paste = await renderHook(() => useReferenceImagePaste(props));
        const large = new File(["12345"], "big.png", { type: "image/png" });
        await act(async () => {
            expect(paste.current([large])).toBe(true);
        });
        expect(props.onReject).toHaveBeenCalledWith([
            { file: large, reason: "size" },
        ]);
        expect(props.onChange).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        "leaves ordinary paste alone (disabled: %s)",
        async (disabled) => {
            const props = options();
            const paste = await renderHook(() =>
                useReferenceImagePaste({ ...props, disabled }),
            );
            expect(paste.current([])).toBe(false);
            expect(paste.current([text])).toBe(false);
            if (disabled) expect(paste.current([image])).toBe(false);
            expect(props.onChange).not.toHaveBeenCalled();
            expect(props.onReject).not.toHaveBeenCalled();
        },
    );
});
