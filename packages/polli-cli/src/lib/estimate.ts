import { gen } from "./api.js";
import { resolveApiKey } from "./config.js";
import { fail, getOutputMode, printResult } from "./output.js";

// What the model catalog reports for a model; only the fields an estimate needs.
export interface MediaModel {
    name: string;
    aliases?: string[];
    pricing?: Record<string, string>;
    pricing_units?: Record<string, { unit: string; quantity?: number }>;
    // Rates that replace `pricing`, named after a resolution, sometimes with
    // a quality or input.
    pricing_variants?: {
        name?: string;
        label: string;
        pricing?: Record<string, string>;
    }[];
    // The first is the default.
    resolutions?: string[];
    pricing_adjustments?: {
        name: string;
        price: string;
        quantity: number;
        unit: string;
    }[];
    flat_rate?: boolean;
    default_duration?: number;
    // Video and audio: the duration values the model accepts, which the API
    // rejects anything outside of.
    min_duration?: number;
    max_duration?: number;
    allowed_durations?: number[];
}

export interface MediaRequest {
    kind: "image" | "video" | "audio";
    width: number;
    height: number;
    references: number;
    resolution?: string;
    duration?: number;
    audio?: boolean;
    // Audio input size for character- and byte-billed speech models.
    characters?: number;
    bytes?: number;
}

export interface EstimateLine {
    field: string;
    rate: number;
    quantity: number;
    unit: string;
    cost: number;
}

/** Prices one request from the model's listed rates. `total` is null when a
 * listed rate depends on usage only the provider knows (tokens, input sizes). */
export function estimateMediaCost(model: MediaModel, req: MediaRequest) {
    const tier = req.resolution;
    // The CLI sends no quality, and the API default is medium.
    const names = tier
        ? [...(req.references ? [`${tier}_image`] : []), tier, `medium_${tier}`]
        : [];
    const variant = names
        .map((name) => model.pricing_variants?.find((v) => v.name === name))
        .find((v) => v !== undefined);
    const pricing = variant?.pricing ?? model.pricing ?? {};
    const rate = (field: string) =>
        pricing[field] === undefined ? undefined : Number(pricing[field]);
    // Same per-image rule as the model catalog on enter.pollinations.ai.
    const perImage =
        req.kind === "image"
            ? (model.flat_rate ?? rate("promptTextTokens") === undefined)
            : rate("completionVideoTokens") === undefined;
    const duration = req.duration ?? model.default_duration;

    const lines: EstimateLine[] = [];
    const unpriced: string[] = [];
    for (const field of Object.keys(pricing)) {
        const price = rate(field);
        if (field === "currency" || price === undefined) continue;
        // `polli gen audio` sends no reference audio; those input rates do not apply.
        if (
            req.kind === "audio" &&
            (field === "promptAudioSeconds" || field === "promptAudioTokens")
        )
            continue;
        const declared = model.pricing_units?.[field];
        const add = (quantity: number, unit: string) => {
            const unitRate = price * (declared?.quantity ?? 1);
            lines.push({
                field,
                rate: unitRate,
                quantity,
                unit,
                cost: unitRate * quantity,
            });
        };

        if (field === "completionImageTokens" && declared?.unit === "megapixel")
            add((req.width * req.height) / 1_000_000, "megapixel");
        else if (field === "completionImageTokens" && perImage) add(1, "image");
        else if (field === "promptImageTokens" && req.references === 0)
            continue;
        else if (field === "promptImageTokens" && perImage && !declared)
            add(req.references, "input image");
        else if (field === "completionVideoSeconds" && duration)
            add(duration, "second");
        else if (field === "completionAudioTokens") {
            if (model.flat_rate) add(1, "generation");
            else if (declared?.unit === "byte" && req.bytes !== undefined)
                add(req.bytes, "byte");
            else if (declared?.unit === "token") unpriced.push(field);
            else if (req.kind === "audio" && req.characters !== undefined)
                add(req.characters, "character");
            else unpriced.push(field);
        } else if (field === "completionAudioSeconds" && duration) {
            if (req.kind === "audio" || req.audio)
                add(duration, "audio second");
        } else if (field === "promptVideoSeconds") continue;
        else unpriced.push(field);
    }
    // Fixed fees on top of the base rates, e.g. a per-generation execution fee.
    for (const fee of model.pricing_adjustments ?? []) {
        if (fee.unit !== "generation") {
            unpriced.push(fee.name);
            continue;
        }
        const unitRate = Number(fee.price) / fee.quantity;
        lines.push({
            field: fee.name,
            rate: unitRate,
            quantity: 1,
            unit: "generation",
            cost: unitRate,
        });
    }

    const total =
        unpriced.length || !lines.length
            ? null
            : lines.reduce((sum, line) => sum + line.cost, 0);
    return { lines, unpriced, total, pricing, variant };
}

const round = (n: number) => Number(n.toPrecision(4));

/** The catalog entry for a media model. `/image/models` lists image and video
 * models alike; `/audio/models` lists audio models. Both include paid-only
 * models even for Quest-only keys. */
export async function resolveMediaModel(
    modelName: string,
    kind: MediaRequest["kind"] = "image",
): Promise<MediaModel | undefined> {
    const path = kind === "audio" ? "/audio/models" : "/image/models";
    const findModel = async (apiKey: string) => {
        const models = await gen<MediaModel[]>(path, {
            apiKey,
        }).catch((err) => fail("Failed to fetch model pricing", err));
        return models.find(
            (model) =>
                model.name === modelName || model.aliases?.includes(modelName),
        );
    };
    let model = await findModel("");
    if (!model) {
        // The keyed catalog can still find a model private to its owner.
        const apiKey = resolveApiKey();
        if (apiKey) model = await findModel(apiKey);
    }
    return model;
}

/** Why the API would refuse this duration for this model, or undefined when
 * it accepts it. Used by `--estimate` only: generation lets the API validate
 * per-model rules, but an estimate has no server round trip to defer to. */
export function durationRejection(
    model: MediaModel,
    duration: number,
): string | undefined {
    const { allowed_durations, min_duration, max_duration } = model;
    if (allowed_durations?.length && !allowed_durations.includes(duration))
        return `--duration ${duration} is not one of ${model.name}'s allowed values: ${allowed_durations.join(", ")}`;
    if (min_duration !== undefined && duration < min_duration)
        return `--duration ${duration} is below ${model.name}'s minimum of ${min_duration}`;
    if (max_duration !== undefined && duration > max_duration)
        return `--duration ${duration} is above ${model.name}'s maximum of ${max_duration}`;
    return undefined;
}

/** Reads catalog pricing for `--estimate` without generating media. */
export async function printEstimate(modelName: string, req: MediaRequest) {
    const model = await resolveMediaModel(modelName, req.kind);
    if (!model)
        fail(
            `Unknown ${req.kind} model: ${modelName}. Run: polli models --type ${req.kind}`,
        );
    // Generation leaves per-model duration rules to the API. An estimate has
    // no such round trip, so don't quote a price for a duration that would be
    // rejected — we already have the model here, at no extra request.
    if (
        (req.kind === "video" || req.kind === "audio") &&
        req.duration !== undefined
    ) {
        const rejected = durationRejection(model as MediaModel, req.duration);
        if (rejected) fail(rejected);
    }
    if (req.resolution && !model?.resolutions?.includes(req.resolution))
        fail(
            `--resolution ${req.resolution} is not one of ${model?.name}'s resolutions: ${model?.resolutions?.join(", ") ?? "none listed"}`,
        );
    const { lines, unpriced, total, pricing, variant } = estimateMediaCost(
        model as MediaModel,
        req,
    );

    const notes = ["The final charge uses the usage the provider reports."];
    if (unpriced.length)
        notes.unshift(
            `Billed by usage known only after generation (${unpriced.join(", ")}).`,
        );
    if (!lines.length && !unpriced.length)
        notes.unshift("This model lists no price.");
    const others = model?.pricing_variants?.filter((v) => v !== variant) ?? [];
    if (others.length)
        notes.push(
            `Other rates apply for: ${others.map((v) => v.label).join(", ")}.`,
        );

    if (getOutputMode() === "json") {
        printResult({
            model: model?.name,
            pollen: total,
            lines,
            unpriced,
            note: notes.join(" "),
        });
        return;
    }
    printResult({
        model: model?.name,
        estimate: total === null ? "unknown" : `$${round(total)}`,
        breakdown:
            lines
                .map(
                    (l) =>
                        `${round(l.quantity)} ${l.unit} × ${round(l.rate)} (${l.field})`,
                )
                .join(", ") || undefined,
        rates: Object.entries(pricing)
            .filter(([k]) => k !== "currency")
            .map(([k, v]) => `${k}=${v}`)
            .join(" "),
        note: notes.join(" "),
    });
}
