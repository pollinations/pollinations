import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type UseRecorderValue, useRecorder } from "./use-recorder.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function setup(options: {
    onRecord?: (file: File) => void;
    onBusyChange?: (busy: boolean) => void;
}) {
    const observed: UseRecorderValue[] = [];
    function Probe() {
        observed.push(
            useRecorder({
                video: false,
                maxBytes: 1024,
                onRecord: options.onRecord ?? (() => {}),
                onBusyChange: options.onBusyChange,
            }),
        );
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return () => observed[observed.length - 1];
}

it("reports unavailable without MediaRecorder support", async () => {
    vi.stubGlobal("MediaRecorder", undefined);
    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("navigator", {});
    const latest = await setup({});
    expect(latest().available).toBe(false);
    expect(latest().state).toBe("idle");
});

it("surfaces a friendly error when the mic is denied", async () => {
    function FakeMediaRecorder() {}
    FakeMediaRecorder.isTypeSupported = () => true;
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("OfflineAudioContext", class {});
    vi.stubGlobal("navigator", {
        mediaDevices: {
            getUserMedia: async () => {
                throw new DOMException("denied", "NotAllowedError");
            },
        },
    });
    const onBusyChange = vi.fn();
    const onRecord = vi.fn();
    const latest = await setup({ onBusyChange, onRecord });
    expect(latest().available).toBe(true);

    await act(async () => latest().toggle());
    expect(latest().state).toBe("idle");
    expect(latest().error).toBe(
        "Microphone access was denied. Allow it in your browser or upload a file.",
    );
    expect(latest().recording).toBe(false);
    expect(latest().waiting).toBe(false);
    expect(onRecord).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
});
