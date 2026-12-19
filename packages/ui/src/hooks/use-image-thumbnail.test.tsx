import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseImageThumbnailResult,
    useImageThumbnail,
} from "./use-image-thumbnail.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function render(file: File) {
    let result!: UseImageThumbnailResult;
    function Probe() {
        result = useImageThumbnail(file, 80);
        return <canvas ref={result.canvasRef} />;
    }
    const context = { clearRect: vi.fn(), drawImage: vi.fn() };
    const canvas = { width: 0, height: 0, getContext: () => context };
    await act(async () => {
        renderer = create(<Probe />, { createNodeMock: () => canvas });
    });
    // Flush the async bitmap draw.
    await act(async () => {});
    return { thumbnail: () => result, canvas, context };
}

it("draws a cover-cropped square thumbnail", async () => {
    const bitmap = { width: 200, height: 100, close: vi.fn() };
    const createImageBitmap = vi.fn(async () => bitmap);
    vi.stubGlobal("createImageBitmap", createImageBitmap);
    const file = new File(["png"], "photo.png", { type: "image/png" });

    const { thumbnail, canvas, context } = await render(file);

    expect(createImageBitmap).toHaveBeenCalledWith(file);
    expect(thumbnail().canPreview).toBe(true);
    expect(canvas.width).toBe(80);
    expect(canvas.height).toBe(80);
    expect(context.clearRect).toHaveBeenCalledWith(0, 0, 80, 80);
    expect(context.drawImage).toHaveBeenCalledWith(bitmap, -40, 0, 160, 80);
    expect(bitmap.close).toHaveBeenCalled();
});

it("does not preview unsupported image types", async () => {
    const createImageBitmap = vi.fn();
    vi.stubGlobal("createImageBitmap", createImageBitmap);
    const file = new File(["heic"], "photo.heic", { type: "image/heic" });

    const { thumbnail } = await render(file);

    expect(thumbnail().canPreview).toBe(false);
    expect(createImageBitmap).not.toHaveBeenCalled();
});

it("falls back when the bitmap cannot be decoded", async () => {
    vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => {
            throw new Error("decode failed");
        }),
    );
    const file = new File(["png"], "broken.png", { type: "image/png" });

    const { thumbnail } = await render(file);

    expect(thumbnail().canPreview).toBe(false);
});
