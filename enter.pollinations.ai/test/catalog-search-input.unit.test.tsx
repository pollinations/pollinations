import { EditableCombobox, Switch, TabButton } from "@pollinations/ui";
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

it("cancels an empty status draft without consuming the preceding search text", async () => {
    const search = await renderSearch(<Models />);
    await act(async () => search().onChange("gemini status:"));
    const preventDefault = vi.fn();
    await act(async () =>
        search().onKeyDown({
            key: "Backspace",
            currentTarget: { selectionStart: search().value.length },
            preventDefault,
        }),
    );
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(search().value).toBe("gemini");
    expect(search().startContent.props.draft).toBeUndefined();
});

it("keeps Hide unavailable usable with the extra filters closed and out of the search chips", async () => {
    const search = await renderSearch(<Models />);
    const toggle = () => renderer?.root.findByType(Switch).props;
    expect(toggle().ariaLabel).toBe("Hide unavailable");
    expect(toggle().disabled).toBe(false);
    await act(async () => toggle().onChange(true));
    expect(toggle().checked).toBe(true);
    expect(search().startContent.props.tokens).toHaveLength(0);
    await act(async () => toggle().onChange(false));
    expect(toggle().checked).toBe(false);
});

it("keeps a filter removed when changing categories before the search debounce", async () => {
    vi.useFakeTimers();
    route = { category: "text", q: "source:official status:unknown" };
    const search = await renderSearch(<Models />);
    const tab = (value: string) =>
        renderer?.root
            .findAllByType(TabButton)
            .find((tab) => tab.props["data-value"] === value)?.props;
    expect(tab("image").disabled).toBe(true);
    expect(tab("text").disabled).toBe(false);
    expect(tab("text").active).toBe(true);
    expect(search().startContent.props.tokens).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
        await act(async () =>
            search().onKeyDown({ key: "Backspace", preventDefault: vi.fn() }),
        );
    }
    expect(search().startContent.props.tokens).toHaveLength(0);
    await act(async () => tab("text").onClick());
    await act(async () => renderer?.update(<Models />));
    await act(async () => {
        vi.advanceTimersByTime(250);
    });
    expect(route).toEqual({
        category: undefined,
        q: "status:all source:official",
    });
    expect(search().startContent.props.tokens).toHaveLength(0);
});
