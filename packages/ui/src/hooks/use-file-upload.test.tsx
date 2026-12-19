import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseFileUploadOptions,
    type UseFileUploadResult,
    useFileUpload,
} from "./use-file-upload.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

it("guards the document against file drops while mounted", async () => {
    const documentStub = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    };
    vi.stubGlobal("document", documentStub);
    function Probe() {
        useFileUpload({
            value: [],
            onChange: () => {},
            maxFiles: 1,
            maxSizeBytes: 10,
        });
        return null;
    }

    await act(async () => {
        renderer = create(<Probe />);
    });
    expect(documentStub.addEventListener).toHaveBeenCalledWith(
        "dragover",
        expect.any(Function),
    );
    expect(documentStub.addEventListener).toHaveBeenCalledWith(
        "drop",
        expect.any(Function),
    );

    await act(async () => renderer?.unmount());
    renderer = undefined;
    expect(documentStub.removeEventListener).toHaveBeenCalledTimes(2);
});

it("adds picked files, clears the input and opens the picker", async () => {
    vi.stubGlobal("document", {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    });
    const onChange = vi.fn();
    const options: UseFileUploadOptions = {
        value: [],
        onChange,
        accept: "audio/*",
        maxFiles: 2,
        maxSizeBytes: 10,
    };
    let result!: UseFileUploadResult;
    function Probe() {
        result = useFileUpload(options);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    expect(result.inputId).toBeTruthy();
    expect(result.hasRoom).toBe(true);

    const picked = new File(["12345"], "picked.wav", { type: "audio/wav" });
    const input = { files: [picked], value: "C:\\fakepath\\picked.wav" };
    await act(async () =>
        result.onInputChange({ currentTarget: input } as never),
    );
    expect(onChange).toHaveBeenCalledWith([picked]);
    expect(input.value).toBe("");

    const click = vi.fn();
    result.inputRef.current = { click } as unknown as HTMLInputElement;
    result.openPicker();
    expect(click).toHaveBeenCalledOnce();
});
