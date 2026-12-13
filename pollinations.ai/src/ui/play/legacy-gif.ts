import type { ImageFormats } from "./image-output";

type LegacyGifModel = {
    id: string;
    category: string;
    outputFormats?: ImageFormats;
};

export function legacyGifSelection(
    models: readonly LegacyGifModel[],
    linkedModel?: LegacyGifModel,
) {
    const image = linkedModel?.category === "image" ? linkedModel : undefined;
    const model =
        image ??
        models.find(
            (model) =>
                model.category === "image" &&
                (model.outputFormats?.gif?.mode === "native" ||
                    model.outputFormats?.gif?.mode === "selectable"),
        ) ??
        models.find(
            (model) =>
                model.category === "image" &&
                model.outputFormats?.svg?.mode !== "native",
        ) ??
        models.find((model) => model.category === "image");
    return {
        model: model?.id,
        format:
            model?.outputFormats?.gif?.mode === "selectable"
                ? "gif"
                : undefined,
    };
}
