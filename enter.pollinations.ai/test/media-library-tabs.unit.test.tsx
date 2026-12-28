import { Dropdown, EditableCombobox, TabButton } from "@pollinations/ui";
import type { ReactElement, ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaResults } from "../frontend/src/routes/_dashboard.media.tsx";

const mediaGet = vi.hoisted(() =>
    vi.fn(async () => Response.json({ items: [], hasMore: false })),
);
vi.mock("../frontend/src/api.ts", () => ({
    apiClient: { account: { media: { $get: mediaGet } } },
}));
vi.mock("@pollinations/ui", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@pollinations/ui")>()),
    Dropdown: () => null,
    EditableCombobox: ({ startContent }: { startContent?: ReactNode }) => (
        <>{startContent}</>
    ),
    TabButton: () => null,
}));
vi.mock("../frontend/src/components/copy-docs.tsx", () => ({
    CopyDocs: () => null,
}));
vi.mock("../frontend/src/components/pollen/pollen-balance.tsx", () => ({
    Footnotes: () => null,
}));

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mediaGet.mockClear();
});

describe("Media library source tabs", () => {
    it("preserves the upload type and query when pressing the active tab, but resets them when switching source", async () => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        vi.useFakeTimers();
        let renderer!: ReactTestRenderer;
        await act(async () => {
            renderer = create(<MediaResults />);
        });
        const search = () => renderer.root.findByType(EditableCombobox).props;
        const chooseTab = async (ariaLabel: string) => {
            await act(async () => {
                const tab = renderer.root
                    .findAllByType(TabButton)
                    .find(
                        (candidate) => candidate.props.ariaLabel === ariaLabel,
                    );
                expect(tab).toBeDefined();
                tab?.props.onClick();
            });
        };
        try {
            await chooseTab("Uploaded");
            const other = renderer.root
                .findByType(Dropdown)
                .props.children(() => {})
                .find((item: ReactElement) => item.key === "other");
            await act(async () => other.props.onClick());
            await act(async () => search().onChange("launch notes"));
            await act(async () => vi.advanceTimersByTime(300));
            expect(mediaGet).toHaveBeenLastCalledWith(
                {
                    query: expect.objectContaining({
                        source: "uploaded",
                        type: "other",
                        q: "launch notes",
                    }),
                },
                expect.anything(),
            );
            mediaGet.mockClear();

            await chooseTab("Uploaded");
            expect(search().value).toBe("launch notes");
            expect(mediaGet).not.toHaveBeenCalled();

            await chooseTab("Generated");
            expect(search().value).toBe("");
            expect(mediaGet).toHaveBeenLastCalledWith(
                {
                    query: {
                        source: "generated",
                        cursor: undefined,
                        limit: expect.any(String),
                    },
                },
                expect.anything(),
            );
        } finally {
            await act(async () => renderer.unmount());
        }
    });
});
