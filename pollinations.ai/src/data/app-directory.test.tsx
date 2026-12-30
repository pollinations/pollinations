import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { useAppDirectory } from "./publicStats";

afterEach(() => vi.unstubAllGlobals());

it("reloads a failed directory on retry without refetching on ordinary renders", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ data: [{ name: "Canvas" }] }));
    vi.stubGlobal("fetch", fetch);

    function Directory({ attempt }: { attempt: number }) {
        const { data, failed } = useAppDirectory({ key: attempt });
        return failed ? "failed" : data[0]?.name;
    }

    let view!: ReactTestRenderer;
    await act(async () => {
        view = create(<Directory attempt={0} />);
    });
    try {
        expect(view.toJSON()).toBe("failed");
        await act(async () => view.update(<Directory attempt={0} />));
        expect(fetch).toHaveBeenCalledTimes(1);
        await act(async () => view.update(<Directory attempt={1} />));
        expect(view.toJSON()).toBe("Canvas");
        expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
        await act(async () => view.unmount());
    }
});
