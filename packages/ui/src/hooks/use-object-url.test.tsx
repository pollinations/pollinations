import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useObjectUrl } from "./use-object-url.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

test("creates a URL per file and revokes the previous one", () => {
    let created = 0;
    const revoked: string[] = [];
    vi.stubGlobal("URL", {
        createObjectURL: () => `blob:${++created}`,
        revokeObjectURL: (url: string) => revoked.push(url),
    });

    const first = new File(["a"], "a.png");
    const second = new File(["b"], "b.png");
    const urls: string[] = [];
    function Probe({ file }: { file: File | null }) {
        urls.push(useObjectUrl(file));
        return null;
    }
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
        renderer = create(<Probe file={first} />);
    });
    act(() => renderer?.update(<Probe file={second} />));

    expect(urls[urls.length - 1]).toBe("blob:2");
    expect(revoked).toContain("blob:1");

    act(() => renderer?.update(<Probe file={null} />));
    expect(urls[urls.length - 1]).toBe("");
    act(() => renderer?.unmount());
    expect(revoked).toContain("blob:2");
});
