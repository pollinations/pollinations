import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useCopyToClipboard } from "./use-copy-to-clipboard.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

function renderHook(value: string | (() => string | Promise<string>)) {
    const api: {
        current: ReturnType<typeof useCopyToClipboard> | null;
    } = { current: null };
    function Probe() {
        api.current = useCopyToClipboard(value);
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    if (!api.current) throw new Error("hook did not run");
    return api;
}

test("copies the value and clears the copied state after the timeout", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const api = renderHook("hello");

    await act(async () => api.current?.copy());

    expect(writeText).toHaveBeenCalledWith("hello");
    expect(api.current?.copied).toBe(true);

    await act(async () => {
        vi.advanceTimersByTime(1500);
    });
    expect(api.current?.copied).toBe(false);
});

test("resolves a promised value before writing", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const api = renderHook(() => Promise.resolve("long text"));

    await act(async () => api.current?.copy());

    expect(writeText).toHaveBeenCalledWith("long text");
});

test("reports a rejected write to the caller instead of the copied state", async () => {
    const failure = new Error("denied");
    vi.stubGlobal("navigator", {
        clipboard: { writeText: vi.fn().mockRejectedValue(failure) },
    });
    const onCopyError = vi.fn();
    const api: {
        current: ReturnType<typeof useCopyToClipboard> | null;
    } = { current: null };
    function Probe() {
        api.current = useCopyToClipboard("x", { onCopyError });
        return null;
    }
    act(() => {
        create(<Probe />);
    });

    await act(async () => api.current?.copy());

    expect(onCopyError).toHaveBeenCalledWith(failure);
    expect(api.current?.copied).toBe(false);
});
