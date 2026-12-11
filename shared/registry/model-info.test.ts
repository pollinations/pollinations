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
