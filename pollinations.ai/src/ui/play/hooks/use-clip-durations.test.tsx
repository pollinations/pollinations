import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClipDurations } from "./use-clip-durations";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
});

describe("useClipDurations", () => {
    it("remembers durations and prunes removed clips", async () => {
        const a = new File(["a"], "a.mp3");
        const b = new File(["b"], "b.mp3");
        const observed: ReturnType<typeof useClipDurations>[] = [];
        function Probe({ clips }: { clips: File[] }) {
            observed.push(useClipDurations(clips));
            return null;
        }
        await act(async () => {
            renderer = create(<Probe clips={[a, b]} />);
        });
        const latest = () => observed[observed.length - 1];

        await act(async () => {
            latest().rememberClipDuration(a, 12);
            latest().rememberClipDuration(b, null);
        });
        expect(latest().clipDurations.get(a)).toBe(12);
        expect(latest().clipDurations.get(b)).toBeNull();

        // Same value again: the map instance is reused, no re-render.
        const before = latest().clipDurations;
        await act(async () => latest().rememberClipDuration(a, 12));
        expect(latest().clipDurations).toBe(before);

        // A clip leaving the selection drops out of the map.
        await act(async () => renderer?.update(<Probe clips={[a]} />));
        expect([...latest().clipDurations.keys()]).toEqual([a]);
    });
});
