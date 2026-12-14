import { expect, it } from "vitest";
import {
    getAudioModelsInfo,
    getEmbeddingModelsInfo,
    getImageModelsInfo,
    getModel3dModelsInfo,
    getRealtimeModelsInfo,
    getTextModelsInfo,
    ModelInfoSchema,
} from "./model-info.ts";

it("serves every catalog entry in its published schema", () => {
    const models = [
        getTextModelsInfo,
        getImageModelsInfo,
        getAudioModelsInfo,
        getEmbeddingModelsInfo,
        getRealtimeModelsInfo,
        getModel3dModelsInfo,
    ].flatMap((list) => list());
    const invalid = models.flatMap((model) => {
        const result = ModelInfoSchema.safeParse(model);
        return result.success
            ? []
            : [`${model.name}: ${result.error.issues[0].path.join(".")}`];
    });
    expect(invalid).toEqual([]);
});

it("publishes the video billing floor separately from the clip duration limits", () => {
    const models = getImageModelsInfo();
    const happyhorse = models.find(
        (model) => model.name === "alibaba/happyhorse-1.1",
    );
    expect(ModelInfoSchema.parse(happyhorse)).toMatchObject({
        min_duration: 3,
        min_billed_seconds: 5,
    });
    expect(
        models.find((model) => model.name === "tongyi-mai/z-image-turbo")
            ?.min_billed_seconds,
    ).toBeUndefined();
});
