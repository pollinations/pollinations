import { act, create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
    type UseHideOnScrollResult,
    useHideOnScroll,
} from "./use-hide-on-scroll.ts";

let renderer: ReturnType<typeof create> | undefined;
let hook: UseHideOnScrollResult;

function Probe({ enabled = true }: { enabled?: boolean }) {
    hook = useHideOnScroll({ enabled });
    return <span>{hook.hidden ? "hidden" : "shown"}</span>;
}

function stubWindow() {
    let frames: FrameRequestCallback[] = [];
    const browserWindow = Object.assign(new EventTarget(), {
        scrollY: 0,
        requestAnimationFrame: (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        },
        cancelAnimationFrame: () => {
            frames = [];
        },
    });
    vi.stubGlobal("window", browserWindow);
    return {
        async scrollTo(scrollY: number) {
            browserWindow.scrollY = scrollY;
            await act(async () => {
                browserWindow.dispatchEvent(new Event("scroll"));
                const pending = frames;
                frames = [];
                for (const callback of pending) callback(0);
            });
        },
    };
}

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("hides scrolling down, shows scrolling up or near the top", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const browser = stubWindow();
    await act(async () => {
        renderer = create(<Probe />);
    });
    expect(hook.hidden).toBe(false);

    await browser.scrollTo(100);
    expect(hook.hidden).toBe(true);

    // Small moves under the threshold keep the current state.
    await browser.scrollTo(104);
    expect(hook.hidden).toBe(true);

    await browser.scrollTo(50);
    expect(hook.hidden).toBe(false);

    await browser.scrollTo(200);
    expect(hook.hidden).toBe(true);

    await act(async () => hook.show());
    expect(hook.hidden).toBe(false);

    await browser.scrollTo(300);
    expect(hook.hidden).toBe(true);
    await browser.scrollTo(10);
    expect(hook.hidden).toBe(false);
});

it("never hides while disabled", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const browser = stubWindow();
    await act(async () => {
        renderer = create(<Probe enabled={false} />);
    });
    await browser.scrollTo(500);
    expect(hook.hidden).toBe(false);
});
