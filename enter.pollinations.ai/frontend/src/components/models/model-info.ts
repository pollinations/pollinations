import type { ModelHealth } from "@shared/registry/model-info.ts";
import type { ModelCapability, ModelPrice } from "./types.ts";

export const modelHealthLabels = {
    healthy: "Healthy",
    degraded: "Degraded",
    down: "Down",
    unknown: "No data",
} satisfies Record<ModelHealth["status"], string>;

export function modelHealthStatus(health?: ModelHealth) {
    return health?.success_rate == null ? "unknown" : health.status;
}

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

export const getModelInputModalities = (model: ModelPrice): InputModality[] => {
    const modalities = getInputModalities(model);
    const keys: InputModality[] = [];

    if (modalities.includes("text")) keys.push("text");
    if (modalities.includes("image")) keys.push("image");
    if (modalities.includes("video")) keys.push("video");
    if (modalities.includes("audio")) keys.push("audio");

    return keys;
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

export const getModelCapabilities = (
    model: ModelPrice,
): DisplayCapability[] => {
    const keys: DisplayCapability[] = [];

    if (model.agent) keys.push("agent");
    if (hasToolCalling(model)) keys.push("tool_calling");
    if (hasReasoning(model)) keys.push("reasoning");
    if (hasSearch(model)) keys.push("web_search");
    if (hasCodeExecution(model)) keys.push("code_execution");
    if (hasPollinationsTools(model)) keys.push("pollinations_models");

    return keys;
};

export const getModelCapabilityLabel = (model: ModelPrice): string => {
    const labels: string[] = [];

    if (model.agent) labels.push("Agent");
    if (hasToolCalling(model)) labels.push("Tool calling");
    if (hasReasoning(model)) labels.push("Reasoning");
    if (hasSearch(model)) labels.push("Web search");
    if (hasCodeExecution(model)) labels.push("Code execution");
    if (hasPollinationsTools(model)) labels.push("Pollinations models");

    return labels.join(", ");
};

const hasCapability = (
    model: ModelPrice,
    capability: ModelCapability,
): boolean => model.capabilities.includes(capability);

const hasToolCalling = (model: ModelPrice): boolean =>
    hasCapability(model, "tool_calling");

const hasReasoning = (model: ModelPrice): boolean =>
    hasCapability(model, "reasoning");

const hasSearch = (model: ModelPrice): boolean =>
    hasCapability(model, "web_search");

const hasCodeExecution = (model: ModelPrice): boolean =>
    hasCapability(model, "code_execution");

export const hasPollinationsTools = (model: ModelPrice): boolean =>
    hasCapability(model, "pollinations_models");

/**
 * Check if a model requires paid balance only, not Quest balance.
 */
export const isPaidOnly = (model: ModelPrice): boolean =>
    model.paidOnly === true;

/**
 * Check if a model is marked as alpha (experimental, potentially unstable)
 */
export const isAlpha = (model: ModelPrice): boolean => model.alpha === true;
