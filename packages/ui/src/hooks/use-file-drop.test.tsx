import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseFileDropOptions,
    type UseFileDropResult,
    useFileDrop,
} from "./use-file-drop.ts";

let renderer: ReactTestRenderer | undefined;

const existing = new File(["12345"], "existing.wav", { type: "audio/wav" });
const good = new File(["12345"], "good.wav", { type: "audio/wav" });

async function render(options: UseFileDropOptions) {
    let result!: UseFileDropResult;
    function Probe(props: UseFileDropOptions) {
        result = useFileDrop(props);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe {...options} />);
    });
    return {
        drop: () => result,
        rerender: async (next: UseFileDropOptions) => {
            await act(async () => renderer?.update(<Probe {...next} />));
        },
    };
}

function dropEvent(files: File[]) {
    return {
        preventDefault: vi.fn(),
        dataTransfer: { files },
    } as never;
}

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("partitions dropped files by type, size and count", async () => {
    const onChange = vi.fn();
    const onReject = vi.fn();
    const { drop } = await render({
        value: [existing],
        onChange,
        onReject,
        accept: "audio/*",
        maxFiles: 2,
        maxSizeBytes: 10,
    });
    expect(drop().hasRoom).toBe(true);

    const wrongType = new File(["x"], "notes.txt", { type: "text/plain" });
    const tooBig = new File(["12345678901"], "big.wav", {
        type: "audio/wav",
    });
    const extra = new File(["12345"], "extra.wav", { type: "audio/wav" });
    const event = dropEvent([good, wrongType, tooBig, extra]);
    await act(async () => drop().dropProps.onDrop(event));

    expect(onChange).toHaveBeenCalledWith([existing, good]);
    expect(onReject).toHaveBeenCalledWith([
        { file: wrongType, reason: "type" },
        { file: tooBig, reason: "size" },
        { file: extra, reason: "count" },
    ]);
    expect(drop().error).toBe("");
});

it("shows the first rejection message when there is no onReject", async () => {
    const onChange = vi.fn();
    const { drop } = await render({
        value: [],
        onChange,
        rejectMessages: {
            size: "File exceeds the size limit.",
            count: "Too many clips.",
            type: "Choose a supported file type.",
        },
        accept: "audio/*",
        maxFiles: 1,
        maxSizeBytes: 10,
    });

    await act(async () =>
        drop().addFiles([
            new File(["12345678901"], "big.wav", { type: "audio/wav" }),
        ]),
    );
    expect(drop().error).toBe("File exceeds the size limit.");
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => drop().addFiles([good]));
    expect(drop().error).toBe("");
    expect(onChange).toHaveBeenCalledWith([good]);
});

it("ignores drops while dropDisabled or disabled, and removes by index", async () => {
    const onChange = vi.fn();
    const options: UseFileDropOptions = {
        value: [existing, good],
        onChange,
        accept: "audio/*",
        maxFiles: 3,
        maxSizeBytes: 10,
        dropDisabled: true,
    };
    const { drop, rerender } = await render(options);

    await act(async () => drop().dropProps.onDrop(dropEvent([good])));
    expect(onChange).not.toHaveBeenCalled();
    // Programmatic adds (e.g. a finished recording) still go through.
    await act(async () => drop().addFiles([good]));
    expect(onChange).toHaveBeenCalledWith([existing, good, good]);

    onChange.mockClear();
    await rerender({ ...options, dropDisabled: false, disabled: true });
    await act(async () => drop().addFiles([good]));
    await act(async () => drop().dropProps.onDrop(dropEvent([good])));
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => drop().removeFile(0));
    expect(onChange).toHaveBeenCalledWith([good]);
});
