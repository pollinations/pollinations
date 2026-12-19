import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseCopyToClipboardResult,
    useCopyToClipboard,
} from "./use-copy-to-clipboard.ts";

let renderer: ReturnType<typeof create> | undefined;
let hook: UseCopyToClipboardResult;

function Probe({
    onCopied,
    onCopyError,
}: {
    onCopied?: () => void;
    onCopyError?: (error: unknown) => void;
}) {
    hook = useCopyToClipboard({ onCopied, onCopyError });
    return <span>{hook.copied ? "copied" : "idle"}</span>;
}

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it("copies, shows copied, then resets after the timeout", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onCopied = vi.fn();
    await act(async () => {
        renderer = create(<Probe onCopied={onCopied} />);
    });
    expect(hook.copied).toBe(false);

    let result = false;
    await act(async () => {
        result = await hook.copy("hello");
    });
    expect(result).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("hello");
    expect(onCopied).toHaveBeenCalledOnce();
    expect(hook.copied).toBe(true);

    await act(async () => {
        vi.advanceTimersByTime(1499);
    });
    expect(hook.copied).toBe(true);
    await act(async () => {
        vi.advanceTimersByTime(1);
    });
    expect(hook.copied).toBe(false);
});

it("reports failure and stays idle when the clipboard rejects", async () => {
    const denied = new Error("denied");
    vi.stubGlobal("navigator", {
        clipboard: {
            writeText: vi.fn(async () => {
                throw denied;
            }),
        },
    });
    const onCopyError = vi.fn();
    await act(async () => {
        renderer = create(<Probe onCopyError={onCopyError} />);
    });

    let result = true;
    await act(async () => {
        result = await hook.copy(async () => "hello");
    });
    // Async values without ClipboardItem fall back to writeText.
    expect(result).toBe(false);
    expect(onCopyError).toHaveBeenCalledExactlyOnceWith(denied);
    expect(hook.copied).toBe(false);
});

it("reset clears copied immediately", async () => {
    vi.stubGlobal("navigator", {
        clipboard: { writeText: vi.fn(async () => {}) },
    });
    await act(async () => {
        renderer = create(<Probe />);
    });
    await act(async () => {
        await hook.copy("hello");
    });
    expect(hook.copied).toBe(true);
    await act(async () => hook.reset());
    expect(hook.copied).toBe(false);
});
