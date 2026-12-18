import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import { useHideOnScroll } from "./use-hide-on-scroll.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const frames: FrameRequestCallback[] = [];
vi.stubGlobal("window", {
    scrollY: 0,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
    },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
});

function render(options: Parameters<typeof useHideOnScroll>[0] = {}) {
    const api: { current: ReturnType<typeof useHideOnScroll> | null } = {
        current: null,
    };
    function Probe() {
        api.current = useHideOnScroll(options);
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    if (!api.current) throw new Error("hook did not run");
    return api;
}

function scrollTo(
    target: { scrollTop: number } & EventTarget,
    offset: number,
) {
    target.scrollTop = offset;
    target.dispatchEvent(new Event("scroll"));
    while (frames.length) frames.shift()?.(0);
}

test("hides on a downward scroll and shows on the way back up", () => {
    const target = Object.assign(new EventTarget(), { scrollTop: 0 });
    const targetRef = { current: target as unknown as HTMLElement };
    const api = render({ targetRef });

    act(() => scrollTo(target, 120));
    expect(api.current?.hidden).toBe(true);

    act(() => scrollTo(target, 100));
    expect(api.current?.hidden).toBe(false);
});

test("stays visible near the top and when disabled", () => {
    const target = Object.assign(new EventTarget(), { scrollTop: 0 });
    const targetRef = { current: target as unknown as HTMLElement };
    const api = render({ targetRef });

    act(() => scrollTo(target, 8));
    expect(api.current?.hidden).toBe(false);

    act(() => scrollTo(target, 400));
    expect(api.current?.hidden).toBe(true);
    act(() => api.current?.reveal());
    expect(api.current?.hidden).toBe(false);

    const still = render({ enabled: false });
    expect(still.current?.hidden).toBe(false);
});
