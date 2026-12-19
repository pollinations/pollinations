import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFileQueue } from "./use-file-queue.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

function file(name: string, size: number, type = "image/png"): File {
    return new File([new Uint8Array(size)], name, { type });
}

async function setup(
    options: Omit<
        Parameters<typeof useFileQueue>[0],
        "onChange" | "onReject"
    > & {
        onChange?: (files: File[]) => void;
        onReject?: Parameters<typeof useFileQueue>[0]["onReject"];
    },
) {
    const state = { current: null as ReturnType<typeof useFileQueue> | null };
    function Probe() {
        state.current = useFileQueue({
            onChange: () => {},
            ...options,
        });
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return state;
}

it("appends accepted files and reports rejected ones", async () => {
    const onChange = vi.fn();
    const onReject = vi.fn();
    const existing = file("a.png", 10);
    const state = await setup({
        value: [existing],
        onChange,
        onReject,
        maxFiles: 2,
        maxSizeBytes: 100,
        accept: "image/*",
    });

    const good = file("b.png", 20);
    const big = file("c.png", 200);
    const wrongType = file("d.txt", 10, "text/plain");
    const overflow = file("e.png", 10);
    state.current?.add([good, big, wrongType, overflow]);

    expect(onChange).toHaveBeenCalledExactlyOnceWith([existing, good]);
    expect(onReject).toHaveBeenCalledExactlyOnceWith([
        { file: big, reason: "size" },
        { file: wrongType, reason: "type" },
        { file: overflow, reason: "count" },
    ]);
});

it("exposes canAdd from the file limit and ignores adds while disabled", async () => {
    const onChange = vi.fn();
    const state = await setup({
        value: [file("a.png", 10)],
        onChange,
        maxFiles: 1,
        maxSizeBytes: 100,
        disabled: true,
    });
    expect(state.current?.canAdd).toBe(false);

    state.current?.add([file("b.png", 10)]);
    expect(onChange).not.toHaveBeenCalled();
});
