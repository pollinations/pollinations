import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useOnline } from "./use-online.ts";

afterEach(() => vi.unstubAllGlobals());

test("tracks online and offline events", async () => {
    const browserWindow = new EventTarget();
    const navigatorState = { onLine: true };
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", browserWindow);
    vi.stubGlobal("navigator", navigatorState);

    function DisplayOnline() {
        return <span>{useOnline() ? "online" : "offline"}</span>;
    }
    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
        renderer = create(<DisplayOnline />);
    });
    expect(renderer?.toJSON()).toMatchObject({ children: ["online"] });

    navigatorState.onLine = false;
    await act(async () => {
        browserWindow.dispatchEvent(new Event("offline"));
    });
    expect(renderer?.toJSON()).toMatchObject({ children: ["offline"] });

    navigatorState.onLine = true;
    await act(async () => {
        browserWindow.dispatchEvent(new Event("online"));
    });
    expect(renderer?.toJSON()).toMatchObject({ children: ["online"] });

    await act(async () => renderer?.unmount());
});
