import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import { useReconnectingRun } from "./use-reconnecting-run";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

function render(options: Parameters<typeof useReconnectingRun>[0]) {
    const holder: {
        current: ReturnType<typeof useReconnectingRun> | null;
    } = { current: null };
    function Probe() {
        holder.current = useReconnectingRun(options);
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    return () => {
        if (!holder.current) throw new Error("hook did not run");
        return holder.current;
    };
}

const dropped = () => new TypeError("Failed to fetch");
const options = {
    attempts: 3,
    isDropped: (error: unknown) => error instanceof TypeError,
    waitForVisible: async () => {},
    delayMs: () => 0,
};

test("resends a dropped request until it lands", async () => {
    const onRetry = vi.fn();
    const run = render({ ...options, onRetry });
    const send = vi
        .fn()
        .mockRejectedValueOnce(dropped())
        .mockRejectedValueOnce(dropped())
        .mockResolvedValue("clip.mp4");

    const result = await act(async () => run()(send));

    expect(result).toBe("clip.mp4");
    expect(send).toHaveBeenCalledTimes(3);
    expect(onRetry.mock.calls).toEqual([
        [1, 3],
        [2, 3],
    ]);
});

test("gives up after the last attempt", async () => {
    const run = render(options);
    const send = vi.fn().mockRejectedValue(dropped());

    await expect(run()(send)).rejects.toThrow("Failed to fetch");
    expect(send).toHaveBeenCalledTimes(3);
});

test("never resends an answer from the service itself", async () => {
    const run = render(options);
    const refusal = new Error("Model requires paid credit");
    const send = vi.fn().mockRejectedValue(refusal);

    await expect(run()(send)).rejects.toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);
});
