import {
    EditableCombobox,
    FilterMenu,
    SearchInput,
    TabButton,
} from "@pollinations/ui";
import { type ReactNode, useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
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
    return (type: typeof EditableCombobox | typeof SearchInput = SearchInput) =>
        renderer?.root.findByType(type).props;
}

const menu = (label: string) =>
    renderer?.root
        .findAllByType(FilterMenu)
        .find((menu) => menu.props.label === label)?.props;

it.each([
    ["catalog", <Models key="catalog" />, SearchInput],
    ["base model", <BaseModel key="base-model" />, EditableCombobox],
] as const)(
    "keeps spaces in a multiword %s search",
    async (_name, element, type) => {
        const search = await renderSearch(element);
        for (const character of "gemini flash") {
            await act(async () =>
                search(type).onChange(search(type).value + character),
            );
        }
        expect(search(type).value).toBe("gemini flash");
    },
);

it.each(["", "gemini "])(
    "keeps '%s' when committing No data as a base model status",
    async (prefix) => {
        const props = await renderSearch(<BaseModel />);
        const search = () => props(EditableCombobox);
        for (const character of `${prefix}status:no`) {
            await act(async () =>
                search().onChange(search().value + character),
            );
        }
        expect(search().options).toEqual(["No data "]);
        await act(async () => search().onChange(search().options[0]));
        expect(search().value.trim()).toBe(prefix.trim());
        expect(search().startContent.props.tokens).toContainEqual(
            expect.objectContaining({ token: "status:unknown" }),
        );
    },
);

it("opens an old link with its filters in the menus", async () => {
    route = { q: "source:official status:healthy flux" };
    const search = await renderSearch(<Models />);
    expect(search().value).toBe("flux");
    expect(menu("Source")?.value).toEqual(["official"]);
    expect(menu("Status")?.value).toEqual(["healthy"]);
    await act(async () => search().onChange(""));
    expect(search().value).toBe("");
    expect(menu("Status")?.value).toEqual(["healthy"]);
});

it("moves a typed filter to its menu when the field loses focus", async () => {
    const search = await renderSearch(<Models />);
    await act(async () => search().onChange("fox source:community"));
    expect(menu("Source")?.value).toEqual(["community"]);
    expect(search().value).toBe("fox source:community");
    await act(async () => search().onBlur());
    expect(menu("Source")?.value).toEqual(["community"]);
    expect(search().value).toBe("fox");
});

it("keeps a filter picked just before switching tabs", async () => {
    vi.useFakeTimers();
    route = { category: "text", q: "source:official" };
    await renderSearch(<Models />);
    const tab = (ariaLabel: string) =>
        renderer?.root
            .findAllByType(TabButton)
            .find((tab) => tab.props.ariaLabel === ariaLabel)?.props;
    // Nothing matches in Image, but filters never lock the categories above them.
    expect(tab("Image")?.disabled).toBeFalsy();
    await act(async () => menu("Status")?.onChange(["unknown"]));
    await act(async () => tab("All")?.onClick());
    await act(async () => renderer?.update(<Models />));
    await act(async () => {
        vi.advanceTimersByTime(250);
    });
    expect(route).toEqual({
        category: undefined,
        q: "source:official status:unknown",
    });
    expect(menu("Status")?.value).toEqual(["unknown"]);
});
