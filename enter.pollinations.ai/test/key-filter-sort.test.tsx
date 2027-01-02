import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { ApiKeyList } from "../frontend/src/components/keys/api-key-list.tsx";
import {
    filterKeys,
    sortKeys,
} from "../frontend/src/components/keys/key-filter-sort.ts";
import type { ApiKey } from "../frontend/src/components/keys/types.ts";

vi.mock("../frontend/src/config.ts", () => ({
    config: { genBaseUrl: "https://gen.example" },
    genDocsUrl: (hash = "") => `https://gen.example/docs${hash}`,
}));
// The test renderer has no DOM to portal into: render dialogs in place.
vi.mock("@ark-ui/react/portal", () => ({
    Portal: ({ children }: { children: ReactNode }) => children,
}));

const key = (overrides: Partial<ApiKey> = {}): ApiKey => ({
    id: "key",
    name: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: null,
    metadata: { keyType: "secret" },
    ...overrides,
});

const ids = (keys: ApiKey[]) => keys.map((k) => k.id);

describe("key sorting", () => {
    it("orders by most recent use, never-used keys last", () => {
        const keys = [
            key({ id: "never" }),
            key({ id: "old", lastRequest: "2026-01-02T00:00:00.000Z" }),
            key({ id: "new", lastRequest: "2026-03-01T00:00:00.000Z" }),
        ];
        expect(ids(sortKeys(keys, "recently-used"))).toEqual([
            "new",
            "old",
            "never",
        ]);
    });

    it("orders by smallest remaining budget first, uncapped last", () => {
        const keys = [
            key({ id: "uncapped", pollenBalance: null }),
            key({ id: "big", pollenBalance: 100 }),
            key({ id: "small", pollenBalance: 2 }),
        ];
        expect(ids(sortKeys(keys, "budget"))).toEqual([
            "small",
            "big",
            "uncapped",
        ]);
    });

    it("orders by newest creation date and by name ignoring case", () => {
        const keys = [
            key({ id: "older", name: "beta", createdAt: "2026-01-01" }),
            key({ id: "newer", name: "Alpha", createdAt: "2026-06-01" }),
        ];
        expect(ids(sortKeys(keys, "created"))).toEqual(["newer", "older"]);
        expect(ids(sortKeys(keys, "name"))).toEqual(["newer", "older"]);
        expect(ids(keys)).toEqual(["older", "newer"]);
    });
});

describe("key filtering", () => {
    it("matches name and key prefix case-insensitively", () => {
        const keys = [
            key({ id: "one", name: "Production", start: "sk_abc" }),
            key({ id: "two", name: "dev", start: "sk_xyz" }),
        ];
        expect(ids(filterKeys(keys, "prod"))).toEqual(["one"]);
        expect(ids(filterKeys(keys, "SK_XY"))).toEqual(["two"]);
        expect(ids(filterKeys(keys, "abc prod"))).toEqual(["one"]);
        expect(ids(filterKeys(keys, "  "))).toEqual(["one", "two"]);
    });
});

it("keeps Create when a search hides every key in the tab", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // The sort popover schedules a DOM check even when closed.
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let renderer: ReactTestRenderer | undefined;
    try {
        await act(async () => {
            renderer = create(
                <ApiKeyList
                    apiKeys={[key({ id: "one", name: "Production" })]}
                    tab="secret"
                    onTabChange={vi.fn()}
                    onCreate={vi.fn()}
                    onUpdate={vi.fn()}
                    onDelete={vi.fn()}
                />,
            );
        });
        const root = renderer?.root;
        const search = root?.find(
            (node) =>
                node.type === "input" &&
                node.props["aria-label"] === "Search keys",
        );
        await act(async () =>
            search?.props.onChange({ currentTarget: { value: "nothing" } }),
        );

        const text = JSON.stringify(renderer?.toJSON());
        expect(text).toContain("No keys match");
        expect(text).not.toContain("Production");
        // The tab row keeps its Create button while the search hides the keys.
        // Closed dialogs render too; their Create is a submit button.
        const createButtons = root?.findAll(
            (node) =>
                node.type === "button" &&
                node.props.type === "button" &&
                node.props["aria-haspopup"] === "dialog" &&
                node.findAll((child) => child.children.includes("Create"))
                    .length > 0,
        );
        expect(createButtons).toHaveLength(1);
    } finally {
        await act(async () => renderer?.unmount());
        vi.unstubAllGlobals();
    }
});
