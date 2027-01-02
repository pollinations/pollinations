import { Dropdown, EditableCombobox, TabButton } from "@pollinations/ui";
import type { ReactElement, ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaResults } from "../frontend/src/routes/_dashboard.media.tsx";

// Browsers in another language fall back to it when no locale is given; the page
// builds its formatters on import, so this runs before the imports.
vi.hoisted(() => {
    const italianDefault = <T extends object>(Format: T): T =>
        new Proxy(Format, {
            construct: (target, [locale = "it", options]) =>
                Reflect.construct(target as never, [locale, options]),
        });
    Intl.DateTimeFormat = italianDefault(Intl.DateTimeFormat);
    Intl.NumberFormat = italianDefault(Intl.NumberFormat);
});

const mediaGet = vi.hoisted(() =>
    vi.fn(async () => Response.json({ items: [] as object[], hasMore: false })),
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

describe("Media library table", () => {
    it("shows dates and sizes in English, whatever the browser language", async () => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        vi.useFakeTimers({ now: new Date(2026, 11, 29, 12) });
        mediaGet.mockImplementation(async () =>
            Response.json({
                items: [
                    {
                        id: "file-1",
                        url: "https://media.example/file-1",
                        name: null,
                        model: "black-forest-labs/flux.1-schnell",
                        contentType: "image/jpeg",
                        size: 77_300,
                        tags: [],
                        createdAt: new Date(2026, 11, 28, 13, 5).toISOString(),
                        expiresAt: new Date(2027, 0, 27, 13, 5).toISOString(),
                    },
                ],
                hasMore: false,
            }),
        );
        let renderer!: ReactTestRenderer;
        await act(async () => {
            renderer = create(<MediaResults />);
        });
        try {
            const table = JSON.stringify(renderer.toJSON());
            expect(table).toContain("Dec 28");
            expect(table).toContain("77.3 KB");
        } finally {
            await act(async () => renderer.unmount());
        }
    });
});
