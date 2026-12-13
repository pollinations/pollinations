import { IMAGE_SERVICES, type ImageModelName } from "@shared/registry/image.ts";
import {
    getCostDefinition,
    getRegistryModelDefinition,
} from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";
import { ImageParamsSchema } from "../../src/image/params.ts";
import { quoteMediaRequest } from "../../src/image/quote.ts";

/**
 * The quote for a request as the media routes would parse it.
 */
function quote(
    model: ImageModelName,
    options: Record<string, unknown> = {},
) {
    return quoteMediaRequest(
        model,
        IMAGE_SERVICES[model],
        ImageParamsSchema.parse({ model, ...options }),
    );
}

// fal's live heygen/heygen-video prices (fetched 2026-12-13, the public
// model page): $0.02/s at 480p and $0.035/s at 768p. The $0.01/s launch
// promo ended 2026-10-31; the registry must not quote it forever.
describe("heygen/heygen-video-1 quoted rates (fal promo ended 2026-10-31)", () => {
    it("quotes the live 480p rate on the base sheet", () => {
        expect(
            getCostDefinition("heygen/heygen-video-1")?.completionVideoSeconds,
        ).toBe(0.02);
    });

    it("quotes the live 768p rate on the 768p variant", () => {
        const { costVariants } = getRegistryModelDefinition(
            "heygen/heygen-video-1",
        );
        expect(
            costVariants?.["768p"]?.completionVideoSeconds,
        ).toBe(0.035);
    });

    it("quotes a 5s 480p request at fal's live charge", () => {
        expect(quote("heygen/heygen-video-1", { duration: 5 })).toBeCloseTo(
            0.1,
        );
    });

    it("quotes a 5s 768p request at fal's live charge", () => {
        expect(
            quote("heygen/heygen-video-1", { duration: 5, resolution: "768p" }),
        ).toBeCloseTo(0.175);
    });
});
