import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useScrollLock } from "./use-scroll-lock.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("locks and restores page overflow", async () => {
    const bodyStyle = { overflow: "" };
    const htmlStyle = { overflow: "auto" };
    vi.stubGlobal("document", {
        body: { style: bodyStyle },
        documentElement: { style: htmlStyle },
    });

    function Lock() {
        useScrollLock();
        return null;
    }
    await act(async () => {
        renderer = create(<Lock />);
    });
    expect(bodyStyle.overflow).toBe("hidden");
    expect(htmlStyle.overflow).toBe("hidden");

    await act(async () => renderer?.unmount());
    renderer = undefined;
    expect(bodyStyle.overflow).toBe("");
    expect(htmlStyle.overflow).toBe("auto");
});

it("stays unlocked while disabled", async () => {
    const bodyStyle = { overflow: "" };
    const htmlStyle = { overflow: "" };
    vi.stubGlobal("document", {
        body: { style: bodyStyle },
        documentElement: { style: htmlStyle },
    });

    function NoLock() {
        useScrollLock(false);
        return null;
    }
    await act(async () => {
        renderer = create(<NoLock />);
    });
    expect(bodyStyle.overflow).toBe("");
    expect(htmlStyle.overflow).toBe("");
});
