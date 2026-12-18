import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";
import { useFileThumbnail } from "./use-file-thumbnail.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

function render(file: File) {
    const api: { current: ReturnType<typeof useFileThumbnail> | null } = {
        current: null,
    };
    function Probe() {
        api.current = useFileThumbnail(file, { size: 40 });
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    if (!api.current) throw new Error("hook did not run");
    return api;
}

test("leaves non-image files to the caller's icon", async () => {
    const bitmap = vi.fn();
    vi.stubGlobal("createImageBitmap", bitmap);

    const thumbnail = render(
        new File(["a"], "notes.txt", { type: "text/plain" }),
    );
    await act(async () => {});

    expect(thumbnail.current?.previewable).toBe(false);
    expect(bitmap).not.toHaveBeenCalled();
});

test("falls back to the icon when the image cannot be drawn", async () => {
    vi.stubGlobal(
        "createImageBitmap",
        vi.fn().mockResolvedValue({ width: 10, height: 10, close: vi.fn() }),
    );

    // No canvas is mounted here, so the draw has nowhere to go.
    const thumbnail = render(
        new File(["a"], "photo.png", { type: "image/png" }),
    );
    expect(thumbnail.current?.previewable).toBe(true);
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(thumbnail.current?.previewable).toBe(false);
});
