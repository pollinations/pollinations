import type { ModelCapability, ModelPrice } from "./types.ts";

export const getFixedResolution = (
    model: Pick<ModelPrice, "pricingDimensions">,
): string | undefined => {
    const resolution = model.pricingDimensions?.find(
        ({ key }) => key === "resolution",
    );
    const values = new Set(Object.values(resolution?.values ?? {}));
    return values.size === 1 ? [...values][0] : undefined;
};

const getInputModalities = (model: ModelPrice): string[] =>
    model.inputModalities || ["text"];

export const getModelDisplayName = (model: ModelPrice): string | undefined => {
    if (model.displayName) return model.displayName;
    const description = model.description;
    if (!description) return undefined;
    return description.split(" - ")[0];
};

export const getModelDescriptionWithoutName = (
    model: ModelPrice,
): string | undefined => model.description || undefined;

export type InputModality = "text" | "image" | "video" | "audio";

const INPUT_MODALITIES: InputModality[] = ["text", "image", "video", "audio"];

export const getModelInputModalities = (model: ModelPrice): InputModality[] => {
    const modalities = getInputModalities(model);
    return INPUT_MODALITIES.filter((modality) => modalities.includes(modality));
};

export const getModelModalityLabel = (model: ModelPrice): string => {
    const modalities = getModelInputModalities(model);
    return modalities.length > 0 ? `Input: ${modalities.join(", ")}` : "Input";
};

export type DisplayCapability =
    | "agent"
    | "tool_calling"
    | "reasoning"
    | "web_search"
    | "code_execution"
    | "pollinations_models";

const hasCapability = (
    model: ModelPrice,
    capability: ModelCapability,
): boolean => model.capabilities.includes(capability);

export const hasPollinationsTools = (model: ModelPrice): boolean =>
    hasCapability(model, "pollinations_models");

const DISPLAY_CAPABILITIES: {
    key: DisplayCapability;
    label: string;
    test: (model: ModelPrice) => boolean;
}[] = [
    { key: "agent", label: "Agent", test: (model) => Boolean(model.agent) },
    {
        key: "tool_calling",
        label: "Tool calling",
        test: (model) => hasCapability(model, "tool_calling"),
    },
    {
        key: "reasoning",
        label: "Reasoning",
        test: (model) => hasCapability(model, "reasoning"),
    },
    {
        key: "web_search",
        label: "Web search",
        test: (model) => hasCapability(model, "web_search"),
    },
    {
        key: "code_execution",
        label: "Code execution",
        test: (model) => hasCapability(model, "code_execution"),
    },
    {
        key: "pollinations_models",
        label: "Pollinations models",
        test: hasPollinationsTools,
    },
];

export const getModelCapabilities = (model: ModelPrice): DisplayCapability[] =>
    DISPLAY_CAPABILITIES.filter(({ test }) => test(model)).map(
        ({ key }) => key,
    );

export const getModelCapabilityLabel = (model: ModelPrice): string =>
    DISPLAY_CAPABILITIES.filter(({ test }) => test(model))
        .map(({ label }) => label)
        .join(", ");

/**
 * Check if a model requires paid balance only, not Quest balance.
 */
export const isPaidOnly = (model: ModelPrice): boolean =>
    model.paidOnly === true;

/**
 * Check if a model is marked as alpha (experimental, potentially unstable)
 */
export const isAlpha = (model: ModelPrice): boolean => model.alpha === true;
