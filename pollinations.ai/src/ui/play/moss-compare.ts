import { formatRunCost } from "./run-stats";

export const MOSS_MODEL_ID = "openmoss/moss-image";
export const MOSS_PROMO_END = Date.parse("2027-01-03T00:00:00Z");

const MOSS_COMPARE_SOURCES = new Set([
    "black-forest-labs/flux.1-schnell",
    "tongyi-mai/z-image-turbo",
]);

export type MossCompareInput = {
    modelId: string;
    prompt: string;
    seed?: number;
    width?: number;
    height?: number;
    usedReferenceImage?: boolean;
};

export function buildMossCompareHref(
    input: MossCompareInput,
    options: { mossAvailable: boolean; now?: number },
): string | undefined {
    const now = options.now ?? Date.now();
    if (now >= MOSS_PROMO_END || !options.mossAvailable) return;
    if (!MOSS_COMPARE_SOURCES.has(input.modelId)) return;
    if (input.usedReferenceImage) return;

    const prompt = input.prompt.trim();
    if (!prompt) return;

    const params = new URLSearchParams({
        model: MOSS_MODEL_ID,
        prompt,
    });
    if (input.seed !== undefined) params.set("seed", String(input.seed));
    if (input.width !== undefined) params.set("width", String(input.width));
    if (input.height !== undefined) params.set("height", String(input.height));

    return `/play?${params.toString()}`;
}

export function mossCompareLabel(price?: string): string {
    const parsed = price ? Number(price) : Number.NaN;
    const formatted = Number.isFinite(parsed)
        ? formatRunCost(parsed)
        : undefined;
    return formatted ? `Compare on MOSS (${formatted})` : "Compare on MOSS";
}
