import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModelRunStats } from "./use-model-run-stats";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function render() {
    const observed: (ReturnType<typeof useModelRunStats> | undefined)[] = [];
    function Probe() {
        observed.push(useModelRunStats("https://api.example"));
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return () => observed[observed.length - 1];
}

describe("useModelRunStats", () => {
    it("loads the stats once", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({
                json: async () => ({ data: [{ model: "flux" }] }),
            })),
        );
        const latest = await render();
        expect(latest()).toEqual([{ model: "flux" }]);
        expect(fetch).toHaveBeenCalledOnce();
    });

    it("degrades to an empty list on failure", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("Failed to fetch");
            }),
        );
        const latest = await render();
        expect(latest()).toEqual([]);
    });
});
