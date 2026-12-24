import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useModelStats } from "./use-model-stats";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

async function render(baseUrl = "https://gen.test") {
    const holder: {
        current: ReturnType<typeof useModelStats> | undefined;
    } = { current: undefined };
    function Probe() {
        holder.current = useModelStats(baseUrl);
        return null;
    }
    await act(async () => {
        create(<Probe />);
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return () => holder.current;
}

test("loads the per-model run statistics", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
        json: async () => ({ data: [{ model: "flux", avg_cost_usd: 0.01 }] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const stats = await render();

    expect(fetchMock).toHaveBeenCalledWith(
        "https://gen.test/models/stats",
        expect.objectContaining({ signal: expect.anything() }),
    );
    expect(stats()).toEqual([{ model: "flux", avg_cost_usd: 0.01 }]);
});

test("orders by nothing extra when the statistics fail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const stats = await render();

    expect(stats()).toEqual([]);
});
