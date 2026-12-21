import { EditableCombobox, TabButton } from "@pollinations/ui";
import { type ReactNode, useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseModelInput } from "../frontend/src/components/community-endpoints/base-model-input.tsx";
import { fetchModelCatalog } from "../frontend/src/components/models/model-catalog.ts";
import type { ModelSearch } from "../frontend/src/components/models/model-search.ts";
import { Models } from "../frontend/src/components/models/models.tsx";

vi.mock("@ark-ui/react/portal", () => ({
    Portal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@pollinations/ui", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@pollinations/ui")>()),
    EditableCombobox: () => null,
}));
let route: ModelSearch = {};
vi.mock("@tanstack/react-router", () => ({
    Link: ({ children }: { children: ReactNode }) => children,
    useNavigate:
        () =>
        ({ search }: { search: (previous: ModelSearch) => ModelSearch }) => {
            route = search(route);
        },
    useSearch: () => route,
}));
vi.mock(
    "../frontend/src/components/models/model-catalog.ts",
    async (importOriginal) => ({
        ...(await importOriginal<
            typeof import("../frontend/src/components/models/model-catalog.ts")
        >()),
        fetchModelCatalog: vi.fn(),
    }),
);
vi.mock("../frontend/src/components/models/use-model-stats.ts", () => ({
    useModelStats: () => ({ stats: undefined }),
}));
vi.mock("../frontend/src/config.ts", () => ({
    config: { apiBaseUrl: "/api", genBaseUrl: "https://gen.example" },
    genDocsUrl: () => "https://gen.example/docs",
}));

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    route = {};
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function BaseModel() {
    const [value, setValue] = useState("");
    return (
        <BaseModelInput value={value} disabled={false} onChange={setValue} />
    );
}

async function renderSearch(element: ReactNode) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.mocked(fetchModelCatalog).mockResolvedValue([
        { name: "gemini", category: "text" },
    ]);
    await act(async () => {
        renderer = create(element);
    });
    return () => renderer?.root.findByType(EditableCombobox).props;
}

describe.each([
    ["catalog", <Models key="catalog" />],
    ["base model", <BaseModel key="base-model" />],
])("%s search", (name, element) => {
    it("keeps spaces when typing a multiword search", async () => {
        const search = await renderSearch(element);
        for (const character of "gemini flash") {
            await act(async () => {
                search().onChange(search().value + character);
            });
        }
        expect(search().value).toBe("gemini flash");
    });
    it.each(["", "gemini "])(
        "keeps '%s' when committing No data as a status",
        async (prefix) => {
            const search = await renderSearch(element);
            for (const character of `${prefix}status:no`) {
                await act(async () =>
                    search().onChange(search().value + character),
                );
            }
            expect(search().options).toEqual([
                name === "catalog" ? `${prefix}No data ` : "No data ",
            ]);
            await act(async () => search().onChange(search().options[0]));
            expect(search().value.trim()).toBe(prefix.trim());
            expect(search().startContent.props.tokens).toContainEqual(
                expect.objectContaining({ token: "status:unknown" }),
            );
        },
    );
});

it("keeps Source removed when switching tabs before the search debounce", async () => {
    vi.useFakeTimers();
    route = { category: "text", q: "status:all source:official" };
    const search = await renderSearch(<Models />);
    const tab = (ariaLabel: string) =>
        renderer?.root
            .findAllByType(TabButton)
            .find((tab) => tab.props.ariaLabel === ariaLabel)?.props;
    expect(tab("Image").disabled).toBe(true);
    expect(tab("Text").disabled).toBe(false);
    expect(tab("All").disabled).toBe(false);
    for (let i = 0; i < 2; i++) {
        await act(async () =>
            search().onKeyDown({ key: "Backspace", preventDefault: vi.fn() }),
        );
    }
    expect(search().startContent.props.tokens).toHaveLength(1);
    await act(async () => tab("All").onClick());
    await act(async () => renderer?.update(<Models />));
    await act(async () => {
        vi.advanceTimersByTime(250);
    });
    expect(route).toEqual({ category: undefined, q: "status:all" });
    expect(search().startContent.props.tokens).toHaveLength(1);
});

it("keeps every filter applied when the search text is cleared", async () => {
    route = { q: "source:official status:healthy flux" };
    const search = await renderSearch(<Models />);
    expect(search().value).toBe("flux");
    await act(async () => search().onChange(""));
    expect(search().value).toBe("");
    expect(search().startContent.props.draft).toBeUndefined();
    expect(
        search().startContent.props.tokens.map(
            ({ token }: { token: string }) => token,
        ),
    ).toEqual(["source:official", "status:healthy"]);
});
