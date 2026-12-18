import type { ModelInfo } from "@pollinations/sdk";
import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import { categoryLabel, useModelOptions } from "./use-model-options.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const model = (id: string, category: string, title?: string) =>
    ({ id, name: id, category, title }) as unknown as ModelInfo;

const models = [
    model("image/zeta", "image"),
    model("image/alpha", "image", "Alpha"),
    model("text/alpha", "text"),
];

function render(category: "image" | "text", value: string) {
    const api: { current: ReturnType<typeof useModelOptions> | null } = {
        current: null,
    };
    function Probe() {
        api.current = useModelOptions(models, category, value);
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    if (!api.current) throw new Error("hook did not run");
    return api.current;
}

test("offers only the selected category, ordered by id", () => {
    const { options } = render("image", "image/alpha");

    expect(options.map((item) => item.id)).toEqual([
        "image/alpha",
        "image/zeta",
    ]);
});

test("labels the trigger with the model title and its category", () => {
    expect(render("image", "image/alpha")).toMatchObject({
        label: "Alpha",
        accessibleLabel: "Image model: Alpha",
    });
    expect(render("text", "")).toMatchObject({
        label: "Select",
        accessibleLabel: "Select text model",
    });
});

test("names every category", () => {
    expect(categoryLabel("3d")).toBe("3D");
    expect(categoryLabel("embedding")).toBe("Embeddings");
});
