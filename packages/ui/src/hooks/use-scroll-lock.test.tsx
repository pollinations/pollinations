import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useScrollLock } from "./use-scroll-lock.ts";

afterEach(() => vi.unstubAllGlobals());

test("locks body and html overflow and restores the originals on cleanup", async () => {
    const body = { style: { overflow: "auto" } };
    const documentElement = { style: { overflow: "scroll" } };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", { body, documentElement });

    function Locked({ enabled }: { enabled: boolean }) {
        useScrollLock(enabled);
        return null;
    }
    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
        renderer = create(<Locked enabled={false} />);
    });
    expect(body.style.overflow).toBe("auto");
    expect(documentElement.style.overflow).toBe("scroll");

    await act(async () => {
        renderer?.update(<Locked enabled />);
    });
    expect(body.style.overflow).toBe("hidden");
    expect(documentElement.style.overflow).toBe("hidden");

    await act(async () => {
        renderer?.update(<Locked enabled={false} />);
    });
    expect(body.style.overflow).toBe("auto");
    expect(documentElement.style.overflow).toBe("scroll");

    await act(async () => {
        renderer?.update(<Locked enabled />);
    });
    await act(async () => renderer?.unmount());
    expect(body.style.overflow).toBe("auto");
    expect(documentElement.style.overflow).toBe("scroll");
});
