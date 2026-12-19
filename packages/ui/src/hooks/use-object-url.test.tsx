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

it("creates and revokes object URLs per blob", async () => {
    const revoked: string[] = [];
    let counter = 0;
    vi.stubGlobal("URL", {
        createObjectURL: () => `blob:mock-${++counter}`,
        revokeObjectURL: (url: string) => revoked.push(url),
    });
    const observed: string[] = [];

    function Probe({ blob }: { blob: Blob | null }) {
        observed.push(useObjectUrl(blob));
        return null;
    }
    const first = new Blob(["one"]);
    await act(async () => {
        renderer = create(<Probe blob={first} />);
    });
    expect(observed.at(-1)).toBe("blob:mock-1");

    const second = new Blob(["two"]);
    await act(async () => renderer?.update(<Probe blob={second} />));
    expect(observed.at(-1)).toBe("blob:mock-2");
    expect(revoked).toEqual(["blob:mock-1"]);

    await act(async () => renderer?.unmount());
    renderer = undefined;
    expect(revoked).toEqual(["blob:mock-1", "blob:mock-2"]);
});
