import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHideOnScroll } from "./use-hide-on-scroll.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("hides scrolling down and reveals scrolling up", async () => {
    const target = Object.assign(new EventTarget(), { scrollTop: 0 });
    const frames: FrameRequestCallback[] = [];
    const win = Object.assign(new EventTarget(), {
        requestAnimationFrame: (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        },
        cancelAnimationFrame: () => {},
    });
    vi.stubGlobal("window", win);
    const observed: boolean[] = [];

    function Probe() {
        const { hidden } = useHideOnScroll({
            enabled: true,
            scrollTargetRef: { current: target as unknown as HTMLElement },
        });
        observed.push(hidden);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    expect(observed.at(-1)).toBe(false);

    const scroll = (top: number) => {
        target.scrollTop = top;
        target.dispatchEvent(new Event("scroll"));
        for (const frame of frames.splice(0)) frame(0);
    };

    await act(async () => scroll(200));
    expect(observed.at(-1)).toBe(true);

    // Small jitters keep the header where it is.
    await act(async () => scroll(196));
    expect(observed.at(-1)).toBe(true);

    await act(async () => scroll(100));
    expect(observed.at(-1)).toBe(false);

    // Back near the top the header always shows.
    await act(async () => scroll(200));
    expect(observed.at(-1)).toBe(true);
    await act(async () => scroll(8));
    expect(observed.at(-1)).toBe(false);
});

it("stays visible while disabled", async () => {
    vi.stubGlobal("window", new EventTarget());
    const observed: boolean[] = [];
    function Probe() {
        observed.push(useHideOnScroll({ enabled: false }).hidden);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    expect(observed.at(-1)).toBe(false);
});
