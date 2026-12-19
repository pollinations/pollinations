import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseAudioRecorderOptions,
    type UseAudioRecorderResult,
    useAudioRecorder,
    useVideoRecorder,
} from "./use-audio-recorder.ts";

let renderer: ReactTestRenderer | undefined;
let now = 0;

class FakeMediaRecorder {
    static instances: FakeMediaRecorder[] = [];
    static isTypeSupported = () => true;
    state: RecordingState = "inactive";
    mimeType: string;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(
        readonly stream: MediaStream,
        options?: MediaRecorderOptions,
    ) {
        this.mimeType = options?.mimeType ?? "audio/webm";
        FakeMediaRecorder.instances.push(this);
    }
    start() {
        this.state = "recording";
    }
    stop() {
        this.state = "inactive";
        this.ondataavailable?.({
            data: new Blob(["clip"], { type: this.mimeType }),
        });
        this.onstop?.();
    }
}

function fakeStream() {
    const track = { stop: vi.fn() };
    return {
        track,
        stream: { getTracks: () => [track] } as unknown as MediaStream,
    };
}

function stubBrowser(getUserMedia: ReturnType<typeof vi.fn>) {
    vi.stubGlobal("window", {
        matchMedia: () => ({ matches: true }),
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal(
        "OfflineAudioContext",
        class {
            decodeAudioData = async () => ({
                numberOfChannels: 1,
                sampleRate: 44100,
                getChannelData: () => new Float32Array([0, -0.5, 0.5]),
            });
        },
    );
}

async function render(
    video: boolean,
    options: UseAudioRecorderOptions,
): Promise<() => UseAudioRecorderResult> {
    let result!: UseAudioRecorderResult;
    function Probe() {
        result = video ? useVideoRecorder(options) : useAudioRecorder(options);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return () => result;
}

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    now = 0;
    vi.stubGlobal("performance", { now: () => now });
    FakeMediaRecorder.instances = [];
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it("records audio and delivers a WAV file on stop", async () => {
    const { stream, track } = fakeStream();
    const getUserMedia = vi.fn(async () => stream);
    stubBrowser(getUserMedia);
    const onRecord = vi.fn();
    const onBusyChange = vi.fn();
    const recorder = await render(false, {
        onRecord,
        onBusyChange,
        maxBytes: 1024 * 1024,
    });
    expect(recorder().available).toBe(true);
    expect(recorder().status).toBe("idle");

    await act(async () => recorder().start());
    expect(getUserMedia).toHaveBeenCalledWith({
        audio: { channelCount: 1 },
        video: false,
    });
    expect(recorder().status).toBe("recording");
    expect(recorder().stream).toBe(stream);
    expect(onBusyChange).toHaveBeenCalledWith(true);

    now = 2600;
    await act(async () => {
        vi.advanceTimersByTime(250);
    });
    expect(recorder().elapsedSeconds).toBe(2);

    await act(async () => recorder().stop());
    expect(recorder().status).toBe("idle");
    expect(track.stop).toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(onRecord).toHaveBeenCalledOnce();
    const file = onRecord.mock.calls[0][0] as File;
    expect(file.type).toBe("audio/wav");
    expect(file.name).toMatch(/\.wav$/);
});

it("records video with a camera preview and delivers an MP4 file", async () => {
    const { stream } = fakeStream();
    const getUserMedia = vi.fn(async () => stream);
    stubBrowser(getUserMedia);
    const onRecord = vi.fn();
    const recorder = await render(true, { onRecord, maxBytes: 1024 * 1024 });
    const preview = { srcObject: null as unknown };
    recorder().previewRef.current = preview as unknown as HTMLVideoElement;

    await act(async () => recorder().start());
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: true });
    expect(preview.srcObject).toBe(stream);

    await act(async () => recorder().stop());
    expect(preview.srcObject).toBeNull();
    const file = onRecord.mock.calls[0][0] as File;
    expect(file.type).toBe("video/mp4");
    expect(file.name).toMatch(/\.mp4$/);
});

it("cancel discards the clip without delivering it", async () => {
    const { stream, track } = fakeStream();
    stubBrowser(vi.fn(async () => stream));
    const onRecord = vi.fn();
    const onBusyChange = vi.fn();
    const recorder = await render(false, {
        onRecord,
        onBusyChange,
        maxBytes: 1024,
    });

    await act(async () => recorder().start());
    await act(async () => recorder().cancel());

    expect(recorder().status).toBe("idle");
    expect(recorder().error).toBe("");
    expect(track.stop).toHaveBeenCalled();
    expect(onRecord).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
});

it("reports denied microphone access and clears busy", async () => {
    stubBrowser(
        vi.fn(async () => {
            throw new DOMException("denied", "NotAllowedError");
        }),
    );
    const onBusyChange = vi.fn();
    const recorder = await render(false, {
        onRecord: vi.fn(),
        onBusyChange,
        maxBytes: 1024,
    });

    await act(async () => recorder().start());

    expect(recorder().status).toBe("idle");
    expect(recorder().error).toBe(
        "Microphone access was denied. Allow it in your browser or upload a file.",
    );
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
});

it("writes the mic level to the meter element while recording", async () => {
    const { stream } = fakeStream();
    stubBrowser(vi.fn(async () => stream));
    vi.stubGlobal("window", {
        matchMedia: () => ({ matches: false }),
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
    });
    const close = vi.fn(async () => {});
    vi.stubGlobal(
        "AudioContext",
        class {
            createAnalyser = () => ({
                fftSize: 0,
                getFloatTimeDomainData: (samples: Float32Array) =>
                    samples.fill(0.5),
            });
            createMediaStreamSource = () => ({ connect: vi.fn() });
            resume = async () => {};
            close = close;
        },
    );
    const recorder = await render(false, {
        onRecord: vi.fn(),
        maxBytes: 1024 * 1024,
    });
    const setProperty = vi.fn();
    recorder().meterRef({
        style: { setProperty },
    } as unknown as HTMLElement);

    await act(async () => recorder().start());
    await act(async () => {
        vi.advanceTimersByTime(100);
    });
    expect(setProperty).toHaveBeenCalledWith("--mic-level", "1");

    await act(async () => recorder().stop());
    expect(close).toHaveBeenCalled();
});
