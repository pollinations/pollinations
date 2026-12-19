import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useObjectUrl } from "./use-object-url.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("creates an object URL and revokes it on change and unmount", async () => {
    let next = 0;
    const createObjectURL = vi.fn(() => `blob:clip-${++next}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const first = new File(["a"], "a.wav", { type: "audio/wav" });
    const second = new File(["b"], "b.wav", { type: "audio/wav" });
    let url = "";
    function Probe({ file }: { file: File | null }) {
        url = useObjectUrl(file);
        return null;
    }

    await act(async () => {
        renderer = create(<Probe file={first} />);
    });
    expect(createObjectURL).toHaveBeenCalledWith(first);
    expect(url).toBe("blob:clip-1");

    await act(async () => renderer?.update(<Probe file={second} />));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:clip-1");
    expect(url).toBe("blob:clip-2");

    await act(async () => renderer?.update(<Probe file={null} />));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:clip-2");
    expect(url).toBe("");

    await act(async () => renderer?.unmount());
    renderer = undefined;
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
});
