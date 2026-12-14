import {
    Children,
    isValidElement,
    type ReactElement,
    type ReactNode,
} from "react";
import { expect, it, vi } from "vitest";
import { ResultPanel } from "./Playground";

const preview = vi.hoisted(() => ({
    pause: vi.fn(),
    expand: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
    ...(await importOriginal<typeof import("react")>()),
    useState: (initial: unknown) => [initial, preview.expand],
    useRef: () => ({ current: { pause: preview.pause } }),
}));

type Element = ReactElement<{
    children?: ReactNode;
    controls?: boolean;
    onClick?: () => void;
    "aria-label"?: string;
}>;

function descendants(node: ReactNode): Element[] {
    return Children.toArray(node).flatMap((child) =>
        isValidElement<Element["props"]>(child)
            ? [child, ...descendants(child.props.children)]
            : [],
    );
}

it("gives the inline preview native controls and pauses it before opening the lightbox", () => {
    const elements = descendants(
        ResultPanel({
            result: {
                type: "video",
                url: "blob:preview",
                filename: "preview.webm",
            },
        }),
    );
    const video = elements.find((element) => element.type === "video");
    expect(video?.props.controls).toBe(true);

    const enlarge = elements.find(
        (element) => element.props["aria-label"] === "Enlarge video",
    );
    expect(enlarge?.props.onClick).toBeTypeOf("function");
    enlarge?.props.onClick?.();
    expect(preview.pause).toHaveBeenCalledTimes(1);
    expect(preview.expand).toHaveBeenCalledWith(true);
    expect(preview.pause.mock.invocationCallOrder[0]).toBeLessThan(
        preview.expand.mock.invocationCallOrder[0],
    );
});
