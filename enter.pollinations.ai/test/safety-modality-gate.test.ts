import { describe, expect, it } from "vitest";
import { CreateEndpointSchema } from "../src/routes/community-endpoints/schemas.ts";

// Issue 169: community embedding and transcription endpoints accepted
// publisher-selected prompt safety features (schemas.ts shared
// RequiredSafetyFeaturesSchema across every modality) and the model catalog
// advertised the safety.sensitive.v1 pricing adjustments
// (gen model-registry.ts appends them for any entry with features), but the
// embedding and transcription routes never call applySafetyToInput — the
// checks the publisher believes protect their upstream are a silent no-op and
// the advertised scan rate can never apply. Reject the selection at
// registration time instead of storing an unenforced promise.

const media = (modality: string) => ({
    name: "m",
    title: "m",
    bearerToken: "t",
    baseUrl: "https://up.example/v1",
    modality,
});

const text = {
    name: "m",
    title: "m",
    bearerToken: "t",
    api: "chat_completions",
    url: "https://up.example/v1/chat/completions",
};

describe("prompt safety modality gate", () => {
    it("rejects safety features on embedding endpoints", () => {
        const parsed = CreateEndpointSchema.safeParse({
            ...media("embedding"),
            requiredSafetyFeatures: ["privacy"],
        });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues[0]).toMatchObject({
            path: ["requiredSafetyFeatures"],
        });
    });

    it("rejects safety features on transcription endpoints", () => {
        const parsed = CreateEndpointSchema.safeParse({
            ...media("transcription"),
            requiredSafetyFeatures: ["secrets", "shield"],
        });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues[0]).toMatchObject({
            path: ["requiredSafetyFeatures"],
        });
    });

    it("still accepts safety features on text endpoints", () => {
        const parsed = CreateEndpointSchema.safeParse({
            ...text,
            requiredSafetyFeatures: ["privacy"],
        });
        expect(parsed.success).toBe(true);
    });

    it("still accepts safety features on every scanning modality", () => {
        for (const modality of ["image", "video", "speech"] as const) {
            const parsed = CreateEndpointSchema.safeParse({
                ...media(modality),
                requiredSafetyFeatures: ["privacy"],
            });
            expect(parsed.success, modality).toBe(true);
        }
    });

    it("accepts embedding and transcription endpoints with no features", () => {
        for (const modality of ["embedding", "transcription"] as const) {
            const parsed = CreateEndpointSchema.safeParse({
                ...media(modality),
                requiredSafetyFeatures: [],
            });
            expect(parsed.success, modality).toBe(true);
        }
    });
});
