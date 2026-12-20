import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion.ts";

let renderer: ReactTestRenderer | undefined;
const originalMatchMedia = (globalThis as { window?: { matchMedia?: unknown } })
    .window?.matchMedia;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    restoreMatchMedia();
});

function restoreMatchMedia() {
    (globalThis as { window?: { matchMedia?: unknown } }).window ??= {};
    (globalThis as { window: { matchMedia?: unknown } }).window.matchMedia =
        originalMatchMedia;
}

function stubMatchMedia(matches: boolean) {
    const matchMedia = vi.fn(
        (query: string) => ({ matches, media: query }) as MediaQueryList,
    );
    (globalThis as { window?: { matchMedia?: unknown } }).window ??= {};
    (globalThis as { window: { matchMedia?: unknown } }).window.matchMedia =
        matchMedia;
    return matchMedia;
}

function probeRead() {
    const observed: ReturnType<typeof usePrefersReducedMotion>[] = [];
    function Probe() {
        observed.push(usePrefersReducedMotion());
        return null;
    }
    return { observed, Probe };
}

describe("usePrefersReducedMotion", () => {
    it("is true when reduce is preferred", async () => {
        const matchMedia = stubMatchMedia(true);

        const { observed, Probe } = probeRead();
        await act(async () => {
            renderer = create(<Probe />);
        });

        expect(observed[observed.length - 1]).toBe(true);
        expect(matchMedia).toHaveBeenCalledWith(
            "(prefers-reduced-motion: reduce)",
        );
    });

    it("is false when reduce is not preferred and reads the preference once", async () => {
        const matchMedia = stubMatchMedia(false);

        const { observed, Probe } = probeRead();
        await act(async () => {
            renderer = create(<Probe />);
        });

        expect(observed[observed.length - 1]).toBe(false);
        expect(matchMedia).toHaveBeenCalledTimes(1);
    });

    it("is false on browsers without matchMedia instead of throwing", async () => {
        (globalThis as { window?: { matchMedia?: unknown } }).window ??= {};
        delete (globalThis as { window: { matchMedia?: unknown } }).window
            .matchMedia;

        const { observed, Probe } = probeRead();
        await act(async () => {
            renderer = create(<Probe />);
        });

        expect(observed[observed.length - 1]).toBe(false);
    });
});
