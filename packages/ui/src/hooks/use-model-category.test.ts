import type { ModelInfo } from "@pollinations/sdk";
import { expect, it } from "vitest";
import { categoryLabel, useModelCategory } from "./use-model-category.ts";

// useModelCategory is renderless: it only derives values, so it can run bare.
const models: ModelInfo[] = [
    { name: "zeta", category: "image" },
    { name: "alpha", category: "image", title: "Alpha" },
    { name: "scribe", category: "text" },
] as unknown as ModelInfo[];

it("filters the category and sorts by id", () => {
    const { options } = useModelCategory({
        models,
        category: "image",
        value: "alpha",
    });
    expect(options.map((model) => model.name)).toEqual(["alpha", "zeta"]);
});

it("derives trigger labels for the current model", () => {
    const selected = useModelCategory({
        models,
        category: "image",
        value: "alpha",
    });
    expect(selected.currentModel?.name).toBe("alpha");
    expect(selected.modelLabel).toBe("Alpha");
    expect(selected.accessibleLabel).toBe("Image model: Alpha");

    const empty = useModelCategory({ models, category: "video", value: "" });
    expect(empty.currentModel).toBeUndefined();
    expect(empty.modelLabel).toBe("Select");
    expect(empty.accessibleLabel).toBe("Select video model");
});

it("labels every category", () => {
    expect(categoryLabel("embedding")).toBe("Embeddings");
    expect(categoryLabel("3d")).toBe("3D");
});
