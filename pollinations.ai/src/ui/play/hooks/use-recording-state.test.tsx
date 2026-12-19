import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecordingState } from "./use-recording-state";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
});

describe("useRecordingState", () => {
    it("unions the audio and video recorder flags", async () => {
        const observed: ReturnType<typeof useRecordingState>[] = [];
        function Probe() {
            observed.push(useRecordingState());
            return null;
        }
        await act(async () => {
            renderer = create(<Probe />);
        });
        const latest = () => observed[observed.length - 1];
        expect(latest().recording).toBe(false);

        await act(async () => latest().setRecordingAudio(true));
        expect(latest().recording).toBe(true);
        expect(latest().recordingAudio).toBe(true);
        expect(latest().recordingVideo).toBe(false);

        await act(async () => latest().setRecordingVideo(true));
        await act(async () => latest().setRecordingAudio(false));
        expect(latest().recording).toBe(true);

        await act(async () => latest().setRecordingVideo(false));
        expect(latest().recording).toBe(false);
    });
});
