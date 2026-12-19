import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useMediaRecorder } from "./use-media-recorder.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

function render(options: Parameters<typeof useMediaRecorder>[0]) {
    const api: { current: ReturnType<typeof useMediaRecorder> | null } = {
        current: null,
    };
    function Probe() {
        api.current = useMediaRecorder(options);
        return null;
    }
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
        renderer = create(<Probe />);
    });
    if (!api.current) throw new Error("hook did not run");
    return { api, unmount: () => act(() => renderer?.unmount()) };
}

function stubCapture() {
    const stream = { getTracks: () => [] };
    vi.stubGlobal("navigator", {
        mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
    class FakeRecorder {
        static isTypeSupported = () => true;
        stream = stream;
        mimeType = "video/webm";
        state: "inactive" | "recording" = "inactive";
        ondataavailable?: (event: { data: Blob }) => void;
        onstop?: () => void;
        constructor() {}
        start() {
            this.state = "recording";
        }
        stop() {
            this.state = "inactive";
            this.ondataavailable?.({
                data: new Blob(["take"], { type: "video/webm" }),
            });
            this.onstop?.();
        }
    }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
}

test("hides the control where the browser cannot record", async () => {
    vi.stubGlobal("MediaRecorder", undefined);
    const { api } = render({ video: true, maxBytes: 1024, onRecord: () => {} });
    await act(async () => {});

    expect(api.current?.available).toBe(false);
});

test("records a video take and hands back a file", async () => {
    stubCapture();
    const onRecord = vi.fn();
    const onBusyChange = vi.fn();
    const { api } = render({
        video: true,
        maxBytes: 1024,
        onRecord,
        onBusyChange,
    });
    await act(async () => {});

    await act(async () => api.current?.start());
    expect(api.current?.phase).toBe("recording");
    expect(api.current?.busy).toBe(false);
    expect(onBusyChange).toHaveBeenCalledWith(true);

    await act(async () => api.current?.stop());

    expect(api.current?.phase).toBe("idle");
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(onRecord).toHaveBeenCalledTimes(1);
    const file = onRecord.mock.calls[0][0] as File;
    expect(file.name).toMatch(/\.webm$/);
    expect(file.size).toBeGreaterThan(0);
});

test("reports a refused microphone with the reason to fix it", async () => {
    vi.stubGlobal("navigator", {
        mediaDevices: {
            getUserMedia: vi
                .fn()
                .mockRejectedValue(
                    new DOMException("denied", "NotAllowedError"),
                ),
        },
    });
    class FakeRecorder {
        static isTypeSupported = () => true;
    }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    const { api } = render({ maxBytes: 1024, onRecord: () => {} });
    await act(async () => {});

    await act(async () => api.current?.start());

    expect(api.current?.phase).toBe("idle");
    expect(api.current?.error).toContain("Microphone access was denied");
});
