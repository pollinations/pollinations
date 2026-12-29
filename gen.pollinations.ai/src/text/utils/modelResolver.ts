import type { ModelDefinition } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import debug from "debug";
import { findModelByName } from "../availableModels.js";
import { mappedReasoningEffort } from "../transforms/createReasoningEffortTransform.js";
import type {
    ChatMessage,
    ServiceError,
    TransformOptions,
    TransformResult,
} from "../types.js";

const log = debug("pollinations:model-resolver");

function modelResolutionError(message: string): ServiceError {
    const error = new Error(message) as ServiceError;
    error.name = "ModelResolutionError";
    error.status = 404;
    return error;
}

/**
 * Resolves model configuration and sets up internal properties.
 * User-provided options take precedence over model defaults.
 */
export function resolveModelConfig(
    messages: ChatMessage[],
    options: TransformOptions,
): TransformResult {
    const requestedModel = options.model;
    if (!requestedModel) {
        throw modelResolutionError("Model is required");
    }
    const staticModelDef = findModelByName(requestedModel);
    const modelDef = options.modelDef ?? staticModelDef;
    const rawConfig = options.modelConfig ?? staticModelDef?.config;

    if (!rawConfig) {
        throw modelResolutionError(
            `Model configuration not found for: ${requestedModel}`,
        );
    }

    const config = (
        typeof rawConfig === "function" ? rawConfig(options) : rawConfig
    ) as Record<string, unknown>;

    // Use this attempt's registry entry, including inherited provider fallbacks.
    const definition: ModelDefinition | undefined = staticModelDef
        ? TEXT_SERVICES[staticModelDef.name as keyof typeof TEXT_SERVICES]
        : undefined;
    const outputTokenFloor = definition?.outputTokenFloor;

    const usedModel = (config.model ||
        config["azure-model-name"] ||
        config["azure-deployment-id"] ||
        config["vertex-model-id"]) as string;

    log(
        "Processing request for model:",
        requestedModel,
        "→",
        usedModel,
        "with provider:",
        config.provider,
    );

    // Filter out undefined values so they don't overwrite config defaults
    const definedOptions = Object.fromEntries(
        Object.entries(options).filter(([_, v]) => v !== undefined),
    );
    const defaults = {
        ...((config.defaultOptions || {}) as Record<string, unknown>),
    };
    const effort = mappedReasoningEffort(
        options.reasoning_effort,
        staticModelDef?.reasoningEffortMap,
    );
    // Either caller-supplied token limit must win before alias conversion.
    if (options.max_tokens != null || options.max_completion_tokens != null) {
        delete defaults.max_tokens;
        delete defaults.max_completion_tokens;
    }

    return {
        messages,
        options: {
            ...defaults,
            ...definedOptions,
            ...(effort === undefined ? {} : { reasoning_effort: effort }),
            // A priced route's processing tier cannot be upgraded by the caller.
            ...(typeof config.serviceTier === "string"
                ? { service_tier: config.serviceTier }
                : {}),
            model: usedModel,
            modelConfig: outputTokenFloor
                ? { ...config, outputTokenFloor }
                : config,
            modelDef,
            requestedModel,
        },
    };
}
