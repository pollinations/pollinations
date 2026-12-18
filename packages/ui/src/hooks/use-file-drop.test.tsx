import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import { useFileDrop } from "./use-file-drop.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const png = (name: string, bytes = 1) =>
    new File([new Uint8Array(bytes)], name, { type: "image/png" });

function render(options: {
    value: File[];
    onChange: (files: File[]) => void;
    onReject?: (rejected: { file: File; reason: string }[]) => void;
    maxFiles?: number;
    maxSizeBytes?: number;
    disabled?: boolean;
}) {
    const api: { current: ReturnType<typeof useFileDrop> | null } = {
        current: null,
    };
    function Probe() {
        api.current = useFileDrop({
            value: options.value,
            onChange: options.onChange,
            onReject: options.onReject,
            maxFiles: options.maxFiles ?? 2,
            maxSizeBytes: options.maxSizeBytes ?? 8,
            disabled: options.disabled,
        });
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    if (!api.current) throw new Error("hook did not run");
    return api.current;
}

test("adds accepted files and reports the reason for each reject", () => {
    const onChange = vi.fn();
    const onReject = vi.fn();
    const drop = render({
        value: [],
        onChange,
        onReject,
        maxSizeBytes: 2,
    });

    const rejected = drop.addFiles([png("keep.png"), png("big.png", 4)]);

    expect(onChange).toHaveBeenCalledWith([expect.any(File)]);
    expect(onChange.mock.calls[0][0].map((file: File) => file.name)).toEqual([
        "keep.png",
    ]);
    expect(rejected).toEqual([{ file: expect.any(File), reason: "size" }]);
    expect(onReject).toHaveBeenCalledWith(rejected);
});

test("stops offering an add control at the limit but still reports drops", () => {
    const onChange = vi.fn();
    const onReject = vi.fn();
    const value = [png("a.png"), png("b.png")];
    const drop = render({ value, onChange, onReject, maxFiles: 2 });

    expect(drop.canAdd).toBe(false);
    drop.addFiles([png("c.png")]);
    expect(onChange).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledWith([
        { file: expect.any(File), reason: "count" },
    ]);
});

test("ignores files while disabled", () => {
    const onChange = vi.fn();
    const drop = render({ value: [], onChange, disabled: true });

    expect(drop.addFiles([png("a.png")])).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
});

test("prevents the browser from opening a dropped file", () => {
    const drop = render({ value: [], onChange: () => {} });
    const preventDefault = vi.fn();
    act(() => {
        drop.dropProps.onDragOver({ preventDefault } as never);
    });
    expect(preventDefault).toHaveBeenCalled();
});
