import { expect, it } from "vitest";
import {
    getAudioModelsInfo,
    getImageModelsInfo,
    getTextModelsInfo,
} from "../../../shared/registry/model-info";
import { decisionForm } from "../ui/play/decision";
import type { ImageFormats } from "../ui/play/image-output";
import { previewImageFormats } from "../ui/play/image-output";
import { videoRatioPresets } from "../ui/play/video-options";
import {
    type AudioCatalogMetadata,
    playgroundModelOverride,
} from "./playground-model-overrides";
import inventory from "./playground-model-overrides.json";

it("keeps model overrides aligned with public registry entries", () => {
    const models = new Map(
        [
            ...getAudioModelsInfo(),
            ...getImageModelsInfo(),
            ...getTextModelsInfo(),
        ].map((model) => [model.name, model]),
    );
    for (const id of Object.keys(inventory)) {
        const model = models.get(id) as
            | (ReturnType<typeof getAudioModelsInfo>[number] &
                  AudioCatalogMetadata & { output_formats?: ImageFormats })
            | undefined;
        const override = playgroundModelOverride(id);
        expect(model, id).toBeDefined();
        expect(override?.reason.trim(), id).toBeTruthy();
        expect(override?.source.trim(), id).toBeTruthy();
        if (!model || !override) continue;

        if (model.frame_conflicts) {
            expect(override, id).not.toHaveProperty("exclusiveReferences");
        }
        if (override.ratioPreset) {
            expect(model.category, id).toBe("video");
            expect(videoRatioPresets[override.ratioPreset], id).toBeInstanceOf(
                Array,
            );
            expect(model.aspect_ratios, id).toBeUndefined();
        }

        if (override.decisionQuestionTypes) {
            expect(model.category, id).toBe("decision");
            expect(model.supported_endpoints, id).toContain("/alpha/decisions");
            expect(decisionForm(id, {}).types, id).toEqual(
                override.decisionQuestionTypes,
            );
        }

        if (override.audioCatalog?.max_reference_audios) {
            expect(model.input_modalities, id).toContain("audio");
        }
        if (override.audioCatalog?.transcription_options) {
            expect(model.supported_endpoints, id).toContain(
                "/v1/audio/transcriptions",
            );
        }
        for (const key of [
            "max_reference_audios",
            "audio_input_constraints",
            "transcription_options",
        ] as const) {
            const preview = override.audioCatalog?.[key];
            if (preview !== undefined)
                expect(model[key], `${id} ${key}`).toBeUndefined();
        }

        if (override.imageFormats) {
            expect(model.category, id).toBe("image");
            const preview = previewImageFormats(
                { ...model, output_formats: undefined },
                override.imageFormats,
            );
            for (const [format, entry] of Object.entries(preview ?? {})) {
                expect(model.input_modalities, `${id} ${format}`).toEqual(
                    expect.arrayContaining(entry.input_modalities),
                );
                expect(
                    model.output_formats?.[format],
                    `${id} ${format}`,
                ).toBeUndefined();
            }
        }
    }
});
