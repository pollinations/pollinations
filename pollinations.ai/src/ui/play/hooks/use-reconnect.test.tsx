import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    connectionDropped,
    RECONNECT_ATTEMPTS,
    useReconnect,
} from "./use-reconnect";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", {
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
    });
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

async function setup(options: Parameters<typeof useReconnect>[0] = {}) {
    let reconnect: ReturnType<typeof useReconnect> | undefined;
    function Probe() {
        reconnect = useReconnect(options);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    if (!reconnect) throw new Error("hook did not run");
    return reconnect;
}

describe("connectionDropped", () => {
    it("matches only network TypeErrors", () => {
        expect(connectionDropped(new TypeError("Failed to fetch"))).toBe(true);
        expect(connectionDropped(new TypeError("Load failed"))).toBe(true);
        expect(connectionDropped(new TypeError("NetworkError"))).toBe(true);
        expect(connectionDropped(new TypeError("Unexpected token"))).toBe(
            false,
        );
        expect(connectionDropped(new Error("Failed to fetch"))).toBe(false);
    });
});

describe("useReconnect", () => {
    it("passes results and other errors through untouched", async () => {
        const reconnect = await setup();
        await expect(reconnect(() => Promise.resolve(42))).resolves.toBe(42);
        const failure = new Error("HTTP 500");
        await expect(reconnect(() => Promise.reject(failure))).rejects.toBe(
            failure,
        );
    });

    it("resends dropped requests with backoff and reports retries", async () => {
        const onRetry = vi.fn();
        const reconnect = await setup({ onRetry });
        vi.useFakeTimers();
        let calls = 0;
        const send = vi.fn(async () => {
            calls += 1;
            if (calls < 3) throw new TypeError("Failed to fetch");
            return "ok";
        });

        const pending = reconnect(send);
        // Backoff delays: 2s after attempt 1, 4s after attempt 2.
        await vi.advanceTimersByTimeAsync(6000);
        await expect(pending).resolves.toBe("ok");
        expect(send).toHaveBeenCalledTimes(3);
        expect(onRetry.mock.calls).toEqual([[2], [3]]);
    });

    it("gives up after the configured attempts", async () => {
        const reconnect = await setup({ attempts: 2 });
        vi.useFakeTimers();
        const send = vi.fn(async () => {
            throw new TypeError("Failed to fetch");
        });

        let caught: unknown;
        const pending = reconnect(send).catch((error) => {
            caught = error;
        });
        await vi.advanceTimersByTimeAsync(4000);
        await pending;

        expect(caught).toBeInstanceOf(TypeError);
        expect(send).toHaveBeenCalledTimes(2);
        expect(RECONNECT_ATTEMPTS).toBeGreaterThanOrEqual(2);
    });
});
