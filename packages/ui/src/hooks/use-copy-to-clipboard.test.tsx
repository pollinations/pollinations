import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseCopyToClipboardValue,
    useCopyToClipboard,
} from "./use-copy-to-clipboard.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

async function setup(value: string | (() => string | Promise<string>)) {
    const observed: UseCopyToClipboardValue[] = [];
    const onCopied = vi.fn();
    const onCopyError = vi.fn();
    function Probe() {
        observed.push(useCopyToClipboard({ value, onCopied, onCopyError }));
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return {
        latest: () => observed[observed.length - 1],
        onCopied,
        onCopyError,
    };
}

it("copies a string and flags copied briefly", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { latest, onCopied, onCopyError } = await setup("Some text");

    expect(latest().copied).toBe(false);
    await act(async () => latest().copy());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Some text");
    expect(latest().copied).toBe(true);
    expect(onCopied).toHaveBeenCalledOnce();
    expect(onCopyError).not.toHaveBeenCalled();

    await act(async () => {
        vi.advanceTimersByTime(1500);
    });
    expect(latest().copied).toBe(false);
});

it("resolves async values and reports write failures", async () => {
    const writeText = vi.fn(async () => {
        throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { latest, onCopied, onCopyError } = await setup(async () => "Async");

    await act(async () => latest().copy());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Async");
    expect(latest().copied).toBe(false);
    expect(onCopied).not.toHaveBeenCalled();
    expect(onCopyError).toHaveBeenCalledOnce();
});
