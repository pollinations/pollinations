import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useOnline } from "./use-online.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("tracks browser online/offline events", async () => {
    const events = new EventTarget();
    const nav = { onLine: true };
    vi.stubGlobal("window", events);
    vi.stubGlobal("navigator", nav);

    function Probe() {
        return <span>{String(useOnline())}</span>;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    expect(renderer?.toJSON()).toMatchObject({ children: ["true"] });

    await act(async () => {
        nav.onLine = false;
        events.dispatchEvent(new Event("offline"));
    });
    expect(renderer?.toJSON()).toMatchObject({ children: ["false"] });

    await act(async () => {
        nav.onLine = true;
        events.dispatchEvent(new Event("online"));
    });
    expect(renderer?.toJSON()).toMatchObject({ children: ["true"] });
});
