import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CopyButton, type CopyButtonProps } from "./CopyButton.tsx";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function render(
    props: Pick<CopyButtonProps, "value" | "onCopied" | "onCopyError">,
) {
    await act(async () => {
        renderer = create(<CopyButton {...props}>Copy</CopyButton>);
    });
    return () =>
        renderer?.root.findByType("button").props.onClick({
            stopPropagation: vi.fn(),
        });
}

it("starts an async clipboard write during the click, before the value resolves", async () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((done) => {
        resolve = done;
    });
    let gesture = true;
    class TestClipboardItem {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
    }
    vi.stubGlobal("ClipboardItem", TestClipboardItem);
    const assertGesture = () => {
        if (!gesture)
            throw new DOMException("Gesture ended", "NotAllowedError");
    };
    const write = vi.fn(async ([item]: TestClipboardItem[]) => {
        assertGesture();
        expect(await (await item.data["text/plain"]).text()).toBe(
            "Fetched docs",
        );
    });
    const writeText = vi.fn(async () => assertGesture());
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    const onCopied = vi.fn();
    const onCopyError = vi.fn();
    const click = await render({ value: () => promise, onCopied, onCopyError });

    await act(async () => {
        const copied = click();
        gesture = false;
        resolve("Fetched docs");
        await copied;
    });

    expect(write).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    expect(onCopied).toHaveBeenCalledOnce();
    expect(onCopyError).not.toHaveBeenCalled();
});

it("keeps using writeText for already available strings", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const click = await render({ value: () => "Existing value" });
    await act(async () => click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Existing value");
});

it("falls back to writeText when ClipboardItem is unavailable", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const click = await render({ value: async () => "Fetched docs" });
    await act(async () => click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Fetched docs");
});

it("falls back to writeText when the browser rejects a promised clipboard representation", async () => {
    class TestClipboardItem {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
    }
    vi.stubGlobal("ClipboardItem", TestClipboardItem);
    const write = vi.fn(async () => {
        throw new DOMException(
            "Unsupported representation",
            "NotSupportedError",
        );
    });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    const onCopied = vi.fn();
    const onCopyError = vi.fn();
    const click = await render({
        value: async () => "Fetched docs",
        onCopied,
        onCopyError,
    });

    await act(async () => click());

    expect(write).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Fetched docs");
    expect(onCopied).toHaveBeenCalledOnce();
    expect(onCopyError).not.toHaveBeenCalled();
});

it.each(["constructor", "write"] as const)(
    "handles synchronous %s failure followed by an asynchronous fetch rejection",
    async (failure) => {
        const unsupported = new TypeError("Unsupported clipboard item");
        class TestClipboardItem {
            constructor() {
                if (failure === "constructor") throw unsupported;
            }
        }
        vi.stubGlobal("ClipboardItem", TestClipboardItem);
        const write = vi.fn(() => {
            throw unsupported;
        });
        const writeText = vi.fn(async () => {});
        vi.stubGlobal("navigator", { clipboard: { write, writeText } });
        const fetchError = new Error("Could not fetch docs");
        let reject!: (error: Error) => void;
        const pending = new Promise<string>((_resolve, fail) => {
            reject = fail;
        });
        const onCopied = vi.fn();
        const onCopyError = vi.fn();
        const click = await render({
            value: () => pending,
            onCopied,
            onCopyError,
        });

        await act(async () => {
            const copied = click();
            reject(fetchError);
            await copied;
        });

        expect(writeText).not.toHaveBeenCalled();
        expect(onCopied).not.toHaveBeenCalled();
        expect(onCopyError).toHaveBeenCalledExactlyOnceWith(fetchError);
    },
);

it("reports failure if both clipboard write methods reject", async () => {
    class TestClipboardItem {}
    vi.stubGlobal("ClipboardItem", TestClipboardItem);
    const denied = new DOMException("Permission denied", "NotAllowedError");
    const write = vi.fn(async () => {
        throw new TypeError("Unsupported representation");
    });
    const writeText = vi.fn(async () => {
        throw denied;
    });
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    const onCopied = vi.fn();
    const onCopyError = vi.fn();
    const click = await render({
        value: async () => "Fetched docs",
        onCopied,
        onCopyError,
    });

    await act(async () => click());

    expect(writeText).toHaveBeenCalledExactlyOnceWith("Fetched docs");
    expect(onCopied).not.toHaveBeenCalled();
    expect(onCopyError).toHaveBeenCalledExactlyOnceWith(denied);
});
