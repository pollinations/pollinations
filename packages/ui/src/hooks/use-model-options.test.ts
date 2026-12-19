import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    type ModelOptionModel,
    type UseModelOptionsOptions,
    type UseModelOptionsResult,
    useModelOptions,
} from "./use-model-options.ts";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function renderOptions<T extends ModelOptionModel>(
    input: UseModelOptionsOptions<T>,
) {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    let result: UseModelOptionsResult<T> | undefined;
    function Probe(props: UseModelOptionsOptions<T>) {
        result = useModelOptions(props);
        return null;
    }
    await act(async () => {
        renderer = create(createElement(Probe, input));
    });
    return {
        get result() {
            if (!result) throw new Error("hook did not render");
            return result;
        },
        async update(next: UseModelOptionsOptions<T>) {
            await act(async () => {
                renderer?.update(createElement(Probe, next));
            });
        },
    };
}

const models: ModelOptionModel[] = [
    {
        id: "zeta",
        name: "zeta-name",
        title: "Zeta",
        category: "image",
        description: "Last",
        paid_only: true,
    },
    { name: "alpha", category: "image" },
    { id: "mid", name: "mid-name", category: "text", paid_only: false },
    { id: "beta", name: "beta-name", category: "image", title: "" },
];

describe("useModelOptions", () => {
    test("filters to the category and sorts by model id", async () => {
        const { result } = await renderOptions({
            models,
            category: "image",
            value: "zeta",
        });

        expect(result.options.map((option) => option.id)).toEqual([
            "alpha",
            "beta",
            "zeta",
        ]);
        // id falls back to name, label to title then name, even empty title.
        expect(result.options.map((option) => option.label)).toEqual([
            "alpha",
            "",
            "Zeta",
        ]);
        expect(result.options[2]).toMatchObject({
            category: "image",
            description: "Last",
            paidOnly: true,
        });
        expect(result.options[2].model).toBe(models[0]);
        expect(result.groups).toEqual([
            { category: "image", options: result.options },
        ]);
        expect(result.current?.id).toBe("zeta");
    });

    test("groups every category in input order when none is chosen", async () => {
        const { result } = await renderOptions({ models });

        expect(result.options.map((option) => option.id)).toEqual([
            "alpha",
            "beta",
            "mid",
            "zeta",
        ]);
        expect(
            result.groups.map((group) => [
                group.category,
                group.options.map((option) => option.id),
            ]),
        ).toEqual([
            ["image", ["alpha", "beta", "zeta"]],
            ["text", ["mid"]],
        ]);
        expect(result.current).toBeUndefined();
    });

    test("keeps uncategorized models in their own group only unfiltered", async () => {
        const mixed: ModelOptionModel[] = [
            { name: "plain" },
            { name: "pictured", category: "image" },
        ];

        const all = await renderOptions({ models: mixed });
        expect(all.result.groups.map((group) => group.category)).toEqual([
            undefined,
            "image",
        ]);

        const filtered = await renderOptions({
            models: mixed,
            category: "image",
        });
        expect(filtered.result.options.map((option) => option.id)).toEqual([
            "pictured",
        ]);
        expect(filtered.result.groups).toHaveLength(1);
    });

    test("resolves the current model across categories, first match wins", async () => {
        const { result } = await renderOptions({
            models: [
                ...models,
                { id: "mid", name: "mid-duplicate", category: "image" },
            ],
            category: "image",
            value: "mid",
        });

        expect(result.current?.model.name).toBe("mid-name");
        expect(result.current?.category).toBe("text");
    });

    test("matches value against name when id is absent", async () => {
        const { result } = await renderOptions({
            models,
            category: "text",
            value: "alpha",
        });

        expect(result.current?.id).toBe("alpha");
        expect(result.options.map((option) => option.id)).toEqual(["mid"]);
    });

    test("returns empty options and groups for no match", async () => {
        const { result } = await renderOptions({
            models,
            category: "audio",
            value: "missing",
        });

        expect(result.options).toEqual([]);
        expect(result.groups).toEqual([]);
        expect(result.current).toBeUndefined();

        const empty = await renderOptions({ models: [], value: "x" });
        expect(empty.result).toEqual({
            options: [],
            groups: [],
            current: undefined,
        });
    });

    test("keeps duplicate ids in input order and does not mutate input", async () => {
        const duplicates: ModelOptionModel[] = [
            { id: "same", name: "first", category: "image" },
            { id: "aaa", name: "earlier", category: "image" },
            { id: "same", name: "second", category: "image" },
        ];
        const { result } = await renderOptions({
            models: duplicates,
            category: "image",
        });

        expect(result.options.map((option) => option.model.name)).toEqual([
            "earlier",
            "first",
            "second",
        ]);
        expect(duplicates.map((model) => model.name)).toEqual([
            "first",
            "earlier",
            "second",
        ]);
    });

    test("sorts ids with localeCompare, not numeric order", async () => {
        const { result } = await renderOptions({
            models: [
                { name: "model2", category: "text" },
                { name: "model10", category: "text" },
            ],
            category: "text",
        });

        expect(result.options.map((option) => option.id)).toEqual([
            "model10",
            "model2",
        ]);
    });

    test("updates when models, category, or value change", async () => {
        const view = await renderOptions({
            models,
            category: "image",
            value: "alpha",
        });
        expect(view.result.current?.id).toBe("alpha");

        await view.update({ models, category: "text", value: "mid" });
        expect(view.result.options.map((option) => option.id)).toEqual(["mid"]);
        expect(view.result.current?.id).toBe("mid");
    });
});
