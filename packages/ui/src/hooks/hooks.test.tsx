import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCopyToClipboard } from "./use-copy-to-clipboard.ts";
import { modelId, useModelCategory } from "./use-model-category.ts";
import { useOnline } from "./use-online.ts";
import { initials } from "./use-user-profile.ts";

(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function renderHook<T>(hook: () => T) {
    const result = {} as { current: T };
    function Probe() {
        result.current = hook();
        return null;
    }
    let renderer: ReturnType<typeof create>;
    act(() => {
        renderer = create(<Probe />);
    });
    return { result, unmount: () => act(() => renderer.unmount()) };
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("useCopyToClipboard", () => {
    it("reports copied for a moment after writing the text", async () => {
        vi.useFakeTimers();
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });
        const onCopied = vi.fn();
        const { result, unmount } = renderHook(() =>
            useCopyToClipboard({ onCopied }),
        );
        await act(async () => {
            await result.current.copy("hello");
        });
        expect(writeText).toHaveBeenCalledWith("hello");
        expect(onCopied).toHaveBeenCalledOnce();
        expect(result.current.copied).toBe(true);
        act(() => {
            vi.advanceTimersByTime(1500);
        });
        expect(result.current.copied).toBe(false);
        unmount();
    });

    it("resolves a lazy value and reports a failed write", async () => {
        const writeText = vi.fn().mockRejectedValue(new Error("denied"));
        vi.stubGlobal("navigator", { clipboard: { writeText } });
        const onCopyError = vi.fn();
        const { result, unmount } = renderHook(() =>
            useCopyToClipboard({ onCopyError }),
        );
        await act(async () => {
            await result.current.copy(() => "lazy");
        });
        expect(writeText).toHaveBeenCalledWith("lazy");
        expect(onCopyError).toHaveBeenCalledOnce();
        expect(result.current.copied).toBe(false);
        unmount();
    });
});

describe("useOnline", () => {
    it("follows the browser's online and offline events", () => {
        const handlers = new Map<string, () => void>();
        let onLine = true;
        vi.stubGlobal("navigator", {
            get onLine() {
                return onLine;
            },
        });
        vi.stubGlobal("window", {
            addEventListener: (type: string, fn: () => void) =>
                handlers.set(type, fn),
            removeEventListener: (type: string) => handlers.delete(type),
        });
        const { result, unmount } = renderHook(() => useOnline());
        expect(result.current).toBe(true);
        onLine = false;
        act(() => handlers.get("offline")?.());
        expect(result.current).toBe(false);
        unmount();
    });
});

describe("useModelCategory", () => {
    const models = [
        { name: "b", id: "b", category: "text" },
        { name: "a", category: "text" },
        { name: "c", id: "c", category: "image" },
    ] as never;

    it("filters by category, sorts by id and finds the selection", () => {
        const { result, unmount } = renderHook(() =>
            useModelCategory(models, "text", "b"),
        );
        expect(result.current.models.map(modelId)).toEqual(["a", "b"]);
        expect(
            result.current.selected && modelId(result.current.selected),
        ).toBe("b");
        unmount();
    });
});

describe("initials", () => {
    it("uses first and last word, or two letters of one word", () => {
        expect(initials("Ada Lovelace King")).toBe("AK");
        expect(initials("ada")).toBe("AD");
        expect(initials("   ")).toBeNull();
    });
});
