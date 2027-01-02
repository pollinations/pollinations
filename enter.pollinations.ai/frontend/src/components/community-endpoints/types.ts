import {
    COMMUNITY_ENDPOINT_PRICE_FIELDS,
    type CommunityEndpointAdvertised,
    type CommunityEndpointApi,
    type CommunityEndpointCapability,
    type CommunityEndpointImagePricing,
    type CommunityEndpointModality,
    type CommunityEndpointPriceField,
    type CommunityEndpointPriceKey,
    type CommunityEndpointPrices,
    type CommunityEndpointSpeechPricing,
    type CommunityEndpointVisibility,
    communityEndpointPriceFieldsForModality,
    isFreeCommunityEndpoint,
    MAX_COMMUNITY_PRICE_PER_IMAGE,
    MAX_COMMUNITY_PRICE_PER_MILLION_TOKENS,
    MAX_COMMUNITY_PRICE_PER_SECOND,
    MAX_COMMUNITY_PRICE_PER_VIDEO_SECOND,
    MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS,
    normalizeCommunityEndpointAdvertised,
    normalizeCommunityEndpointInputModalities,
    normalizeCommunityEndpointModality,
} from "@shared/community-endpoints.ts";
import { freeModelRpm } from "@shared/registry/free-model-limits.ts";
import type { McpServerId } from "@shared/registry/mcp.ts";
import type { ModelInputModality, Usage } from "@shared/registry/registry.ts";
import type { SafetyFeature } from "@shared/schemas/safety.ts";

type EndpointFormPrices = Record<CommunityEndpointPriceKey, string>;

type ManagedAgentBase = {
    id: string;
    name: string;
    title: string;
    description: string | null;
    visibility: CommunityEndpointVisibility;
    requiredSafetyFeatures: SafetyFeature[];
    createdAt: string;
    updatedAt: string;
};

export type ManagedPromptAgent = ManagedAgentBase & {
    type: "prompt_agent";
    systemPrompt: string;
    baseModel: string;
    mcpServers: McpServerId[];
};

export type ManagedCodeAgent = ManagedAgentBase & {
    type: "code_agent";
    repository: string;
    deployedCommitSha: string;
};

export type ManagedAgent = ManagedPromptAgent | ManagedCodeAgent;

type AgentFields = Pick<
    ManagedPromptAgent,
    "systemPrompt" | "baseModel" | "requiredSafetyFeatures" | "mcpServers"
>;

export type AgentFormState = AgentFields &
    ModelListingFormState & {
        type: "prompt_agent" | "code_agent";
        repository: string;
    };

export type CommunityProviderProfile = {
    name: string | null;
    url: string | null;
    iconUrl: string | null;
};

type PendingCommunityEndpointChange = Partial<CommunityEndpointPrices> & {
    effectiveAt: string;
    visibility?: "public";
    paidOnly?: boolean;
    imagePricing?: CommunityEndpointImagePricing;
    speechPricing?: CommunityEndpointSpeechPricing;
};

type CommunityEndpointBase = {
    id: string;
    modelId: string;
    name: string;
    // Always populated by the API, which falls back for un-backfilled rows.
    title: string;
    description: string | null;
    requiredSafetyFeatures: SafetyFeature[];
    // Private is owner-only and free at runtime; saved public pricing remains.
    visibility: CommunityEndpointVisibility;
    pending: PendingCommunityEndpointChange | null;
    // A public model with no successful call is warned, then made private.
    noSuccess: { since: string; unpublishAt: string } | null;
};

export type ProxyCommunityEndpoint = CommunityEndpointBase &
    CommunityEndpointPrices & {
        type: "proxy";
        imagePricing: CommunityEndpointImagePricing;
        speechPricing: CommunityEndpointSpeechPricing;
        inputModalities: ModelInputModality[];
        advertised: CommunityEndpointAdvertised;
        perUserRpm: number | null;
        paidOnly: boolean;
        fallbacks: string[];
        upstreamModel: string;
    } & (
        | { modality: "text"; api: CommunityEndpointApi; url: string }
        | {
              modality: Exclude<CommunityEndpointModality, "text">;
              baseUrl: string;
          }
    );

export type PromptAgentCommunityEndpoint = CommunityEndpointBase & {
    type: "prompt_agent";
};

export type CodeAgentCommunityEndpoint = CommunityEndpointBase & {
    type: "code_agent";
};

export type EndpointAgentCommunityEndpoint = CommunityEndpointBase & {
    type: "endpoint_agent";
    api: CommunityEndpointApi;
    url: string;
    upstreamModel: string;
    perUserRpm: number | null;
};

export type CommunityEndpoint =
    | ProxyCommunityEndpoint
    | PromptAgentCommunityEndpoint
    | CodeAgentCommunityEndpoint
    | EndpointAgentCommunityEndpoint;

export function effectiveEndpointRpm(
    endpoint: CommunityEndpoint,
): number | null {
    if (!("perUserRpm" in endpoint)) return null;
    if (
        endpoint.type === "proxy" &&
        (endpoint.visibility !== "public" || isFreeCommunityEndpoint(endpoint))
    ) {
        return freeModelRpm(endpoint.perUserRpm);
    }
    return endpoint.perUserRpm;
}

export type EditableEndpoint =
    | ProxyCommunityEndpoint
    | EndpointAgentCommunityEndpoint;

/**
 * The model id to offer as an Open WebUI test link, or null when Open WebUI
 * cannot chat with it: image, video,
 * transcription and embedding models never reach its chat picker.
 */
export function openWebUiTestableModelId(
    endpoint: CommunityEndpoint,
): string | null {
    if (endpoint.type === "proxy" && endpoint.modality !== "text") return null;
    return endpoint.modelId;
}

export type FallbackModelOption = {
    modelId: string;
    modality: CommunityEndpointModality;
};

/**
 * Public community models from the model catalog, in dialog option form. The
 * catalog already excludes private models, and the server
 * re-validates modality and pricing on write.
 */
export function publicCommunityFallbackOptions(
    models: {
        name: string;
        type: string;
        community?: boolean;
        agent?: boolean;
        outputModalities?: string[];
    }[],
): FallbackModelOption[] {
    return models
        .filter(
            (model) =>
                model.community &&
                !model.agent &&
                (model.type === "text" ||
                    model.type === "image" ||
                    model.type === "video" ||
                    model.type === "audio" ||
                    model.type === "embedding"),
        )
        .map((model) => ({
            modelId: model.name,
            modality:
                model.type === "image"
                    ? "image"
                    : model.type === "video"
                      ? "video"
                      : model.type === "audio"
                        ? // Catalog type collapses both audio modalities: TTS
                          // models output audio, speech-to-text outputs text.
                          model.outputModalities?.includes("audio")
                            ? "speech"
                            : "transcription"
                        : model.type === "embedding"
                          ? "embedding"
                          : "text",
        }));
}

export type ModelListingFormState = {
    inputModalities: ModelInputModality[];
    capabilities: CommunityEndpointCapability[];
    contextLength: string;
    name: string;
    title: string;
    description: string;
    // private → owner-only, shown only to the owner, no owner-set price;
    // unlisted → callable by anyone with the id, not listed, no owner-set price;
    // public → globally listed + billed to callers.
    // Public is selectable only by allowlisted owners; defaults private.
    visibility: CommunityEndpointVisibility;
    perUserRpm: string;
};

export type EndpointFormState = ModelListingFormState & {
    modality: CommunityEndpointModality;
    // Detected by the endpoint test for image models; "request" until tested.
    imagePricing: CommunityEndpointImagePricing;
    // Chosen by the publisher for speech models.
    speechPricing: CommunityEndpointSpeechPricing;
    // Detected by the endpoint test for text models; true until tested.
    streaming: boolean;
    api: CommunityEndpointApi;
    url: string;
    upstreamModel: string;
    bearerToken: string;
    // Callers may only spend paid balance. Useful for pay-as-you-go upstreams.
    paidOnly: boolean;
    requiredSafetyFeatures: SafetyFeature[];
    // Public community model ids, tried in the order listed.
    fallbacks: string[];
} & EndpointFormPrices;

type ModelListingPayload = {
    inputModalities: ModelInputModality[];
    advertised: CommunityEndpointAdvertised;
    name: string;
    title: string;
    description: string;
    visibility: CommunityEndpointVisibility;
    perUserRpm: number | null;
};

export type EndpointPayload = ModelListingPayload & {
    imagePricing: CommunityEndpointImagePricing;
    speechPricing: CommunityEndpointSpeechPricing;
    upstreamModel: string;
    paidOnly: boolean;
    requiredSafetyFeatures: SafetyFeature[];
    fallbacks: string[];
} & CommunityEndpointPrices &
    (
        | { modality: "text"; api: CommunityEndpointApi; url: string }
        | {
              modality: Exclude<CommunityEndpointModality, "text">;
              baseUrl: string;
          }
    );

export type CommunityEndpointUsage = Record<string, unknown>;

export type CommunityEndpointTestResponse = {
    ok?: boolean;
    message?: string;
    usage?: CommunityEndpointUsage;
    billableUsage?: Usage;
    imagePricing?: CommunityEndpointImagePricing;
    inputModalities?: ModelInputModality[];
    imageEditError?: string;
    streaming?: false;
};

export type ActionState = {
    status: "idle" | "loading" | "success" | "error";
    message?: string;
    usage?: CommunityEndpointUsage;
    billableUsage?: Usage;
};

const emptyPriceForm = Object.fromEntries(
    COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => [field.key, ""]),
) as EndpointFormPrices;

const emptyListingForm: ModelListingFormState = {
    inputModalities: ["text"],
    capabilities: [],
    contextLength: "",
    name: "",
    title: "",
    description: "",
    visibility: "private",
    perUserRpm: "",
};

export const emptyForm: EndpointFormState = {
    ...emptyListingForm,
    modality: "text",
    imagePricing: "request",
    speechPricing: "character",
    streaming: true,
    api: "chat_completions",
    url: "",
    upstreamModel: "",
    bearerToken: "",
    paidOnly: false,
    requiredSafetyFeatures: [],
    fallbacks: [],
    ...emptyPriceForm,
};

export const emptyAgentForm: AgentFormState = {
    ...emptyListingForm,
    type: "prompt_agent",
    systemPrompt: "",
    baseModel: "",
    requiredSafetyFeatures: [],
    mcpServers: [],
    repository: "",
};

export const idleAction: ActionState = { status: "idle" };

export const VISIBILITY_LABELS: Record<CommunityEndpointVisibility, string> = {
    private: "Private",
    unlisted: "Unlisted",
    public: "Public",
};

const TOKENS_PER_MILLION = 1_000_000;

/** Token prices are entered per million; fixed media prices stay per unit. */
export function pricePerTokenToPerMillion(value: number): string {
    return String(Number((value * TOKENS_PER_MILLION).toPrecision(15)));
}

export function pricePerMillionToPerToken(value: string): number {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (!isValidPriceInput(trimmed)) return Number.NaN;
    return Number(trimmed) / TOKENS_PER_MILLION;
}

export function storedPriceToFormValue(
    value: number,
    priceUnit: CommunityEndpointPriceField["priceUnit"] = "million",
): string {
    if (value <= 0) return "";
    return priceUnit === "million"
        ? pricePerTokenToPerMillion(value)
        : String(Number(value.toPrecision(15)));
}

export function formPriceToStoredPrice(
    value: string,
    priceUnit: CommunityEndpointPriceField["priceUnit"] = "million",
): number {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (!isValidPriceInput(trimmed, priceUnit)) return Number.NaN;
    return priceUnit === "million"
        ? pricePerMillionToPerToken(trimmed)
        : Number(trimmed);
}

export function isValidPriceInput(
    value: string,
    priceUnit: CommunityEndpointPriceField["priceUnit"] = "million",
): boolean {
    const trimmed = value.trim();
    if (!trimmed) return true;
    if (trimmed.includes(",")) return false;
    const parsed = Number(trimmed);
    const maximum =
        priceUnit === "image"
            ? MAX_COMMUNITY_PRICE_PER_IMAGE
            : priceUnit === "video_second"
              ? MAX_COMMUNITY_PRICE_PER_VIDEO_SECOND
              : priceUnit === "second"
                ? MAX_COMMUNITY_PRICE_PER_SECOND
                : MAX_COMMUNITY_PRICE_PER_MILLION_TOKENS;
    return (
        Number.isFinite(parsed) &&
        parsed >= 0 &&
        parsed <= maximum &&
        (priceUnit !== "million" ||
            parsed === 0 ||
            parsed >= MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS)
    );
}

export function endpointToForm(endpoint: EditableEndpoint): EndpointFormState {
    const pending = endpoint.pending;
    const visibility = pending?.visibility ?? endpoint.visibility;
    if (endpoint.type === "endpoint_agent") {
        return {
            ...emptyForm,
            name: endpoint.name,
            title: endpoint.title,
            description: endpoint.description ?? "",
            visibility,
            perUserRpm: endpoint.perUserRpm?.toString() ?? "",
            api: endpoint.api,
            url: endpoint.url,
            upstreamModel: endpoint.upstreamModel,
            requiredSafetyFeatures: endpoint.requiredSafetyFeatures,
        };
    }
    const imagePricing = pending?.imagePricing ?? endpoint.imagePricing;
    const fields = new Map(
        communityEndpointPriceFieldsForModality(
            endpoint.modality,
            imagePricing,
        ).map((field) => [field.key, field]),
    );
    return {
        modality: endpoint.modality,
        imagePricing,
        speechPricing: pending?.speechPricing ?? endpoint.speechPricing,
        inputModalities: endpoint.inputModalities,
        capabilities: endpoint.advertised.capabilities ?? [],
        contextLength: endpoint.advertised.contextLength?.toString() ?? "",
        streaming: endpoint.advertised.streaming !== false,
        name: endpoint.name,
        title: endpoint.title,
        description: endpoint.description ?? "",
        visibility,
        perUserRpm: endpoint.perUserRpm?.toString() ?? "",
        api: endpoint.modality === "text" ? endpoint.api : "chat_completions",
        url: endpoint.modality === "text" ? endpoint.url : endpoint.baseUrl,
        upstreamModel: endpoint.upstreamModel,
        bearerToken: "",
        paidOnly: pending?.paidOnly ?? endpoint.paidOnly,
        requiredSafetyFeatures: endpoint.requiredSafetyFeatures,
        fallbacks: endpoint.fallbacks ?? [],
        ...(Object.fromEntries(
            COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => {
                const modalityField = fields.get(field.key);
                const value = pending?.[field.key] ?? endpoint[field.key];
                return [
                    field.key,
                    modalityField
                        ? storedPriceToFormValue(value, modalityField.priceUnit)
                        : "",
                ];
            }),
        ) as EndpointFormPrices),
    };
}

export function agentToForm(agent?: ManagedAgent): AgentFormState {
    if (!agent) return { ...emptyAgentForm };
    return {
        ...emptyAgentForm,
        type: agent.type,
        name: agent.name,
        title: agent.title,
        description: agent.description ?? "",
        visibility: agent.visibility,
        requiredSafetyFeatures: agent.requiredSafetyFeatures,
        ...(agent.type === "code_agent"
            ? { repository: agent.repository }
            : {
                  systemPrompt: agent.systemPrompt,
                  baseModel: agent.baseModel,
                  mcpServers: agent.mcpServers,
              }),
    };
}

function formPricesToPayload(
    form: EndpointFormState,
    modality: CommunityEndpointModality,
    imagePricing: CommunityEndpointImagePricing,
): CommunityEndpointPrices {
    const allowed = new Map(
        communityEndpointPriceFieldsForModality(modality, imagePricing).map(
            (field) => [field.key, field],
        ),
    );
    return Object.fromEntries(
        COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => {
            const modalityField = allowed.get(field.key);
            if (!modalityField) return [field.key, 0];
            if (!isValidPriceInput(form[field.key], modalityField.priceUnit)) {
                const unit =
                    modalityField.priceUnit === "image"
                        ? "image"
                        : modalityField.priceUnit === "second" ||
                            modalityField.priceUnit === "video_second"
                          ? "second"
                          : "1M units";
                throw new Error(
                    `Prices must be within the allowed range per ${unit}, using a dot decimal`,
                );
            }
            return [
                field.key,
                formPriceToStoredPrice(
                    form[field.key],
                    modalityField.priceUnit,
                ),
            ];
        }),
    ) as CommunityEndpointPrices;
}

function hasObservedUsagePath(
    usage: CommunityEndpointUsage | undefined,
    path: string,
): boolean {
    if (!usage) return false;
    let current: unknown = usage;
    for (const part of path.split(".")) {
        if (!current || typeof current !== "object" || !(part in current)) {
            return false;
        }
        current = (current as Record<string, unknown>)[part];
    }
    return typeof current === "number" && Number.isFinite(current);
}

export function hasObservedPriceField(
    usage: CommunityEndpointUsage | undefined,
    field: CommunityEndpointPriceField,
): boolean {
    return field.rawUsagePaths.some((path) =>
        hasObservedUsagePath(usage, path),
    );
}

export function observedUsageValue(
    usage: CommunityEndpointUsage | undefined,
    billableUsage: Usage | undefined,
    field: CommunityEndpointPriceField,
): number | null {
    return hasObservedPriceField(usage, field)
        ? (billableUsage?.[field.usageType] ?? 0)
        : null;
}

export function toAgentPayload(form: AgentFormState) {
    if (form.type === "code_agent") {
        const repository = form.repository.trim();
        if (!repository) {
            throw new Error("GitHub repository is required for a code agent");
        }
        return {
            type: "code_agent" as const,
            repository,
            visibility: form.visibility,
            requiredSafetyFeatures: form.requiredSafetyFeatures,
        };
    }
    return promptAgentPayload(form);
}

export function toAgentUpdatePayload(form: AgentFormState) {
    if (form.type === "code_agent") {
        return {
            visibility: form.visibility,
            requiredSafetyFeatures: form.requiredSafetyFeatures,
        };
    }
    return promptAgentPayload(form);
}

function promptAgentPayload(form: AgentFormState) {
    const systemPrompt = form.systemPrompt.trim();
    if (!systemPrompt) {
        throw new Error("System prompt is required for a prompt agent");
    }
    const baseModel = form.baseModel.trim();
    if (!baseModel) {
        throw new Error("Base model is required for a prompt agent");
    }
    return {
        name: form.name.trim(),
        title: form.title.trim(),
        description: form.description.trim(),
        visibility: form.visibility,
        systemPrompt,
        baseModel,
        requiredSafetyFeatures: form.requiredSafetyFeatures,
        mcpServers: form.mcpServers,
    };
}

function listingFieldsToPayload(form: ModelListingFormState) {
    if (!isValidPerUserRpm(form.perUserRpm)) {
        throw new Error("Per-user RPM must be a positive number");
    }
    return {
        inputModalities: form.inputModalities,
        name: form.name.trim(),
        title: form.title.trim(),
        description: form.description.trim(),
        visibility: form.visibility,
        perUserRpm: form.perUserRpm.trim() ? Number(form.perUserRpm) : null,
    };
}

export function toEndpointPayload(form: EndpointFormState): EndpointPayload {
    const modality = form.modality;
    const imagePricing = modality === "image" ? form.imagePricing : "request";
    return {
        ...listingFieldsToPayload(form),
        ...(modality === "text"
            ? { modality, api: form.api, url: form.url.trim() }
            : { modality, baseUrl: form.url.trim() }),
        imagePricing,
        speechPricing: modality === "speech" ? form.speechPricing : "character",
        advertised: normalizeCommunityEndpointAdvertised(
            {
                capabilities: form.capabilities,
                contextLength: form.contextLength.trim()
                    ? Number(form.contextLength)
                    : undefined,
                streaming: form.streaming ? undefined : false,
            },
            modality,
        ),
        upstreamModel: form.upstreamModel.trim() || form.name.trim(),
        paidOnly: form.paidOnly,
        requiredSafetyFeatures: canCheckPrompts(modality)
            ? form.requiredSafetyFeatures
            : [],
        fallbacks: form.fallbacks,
        ...formPricesToPayload(form, modality, imagePricing),
    };
}

export function isValidPerUserRpm(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return true;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0;
}

/** Suggest a public model ID from the provider model when creating a listing. */
/** Embedding inputs and transcription prompts are never safety checked. */
export const canCheckPrompts = (
    modality: EndpointFormState["modality"],
): boolean => modality !== "embedding" && modality !== "transcription";

export function nextFormState(
    current: EndpointFormState,
    key: keyof EndpointFormState,
    value: string,
    isEdit: boolean,
): EndpointFormState {
    if (key === "modality") {
        const modality = normalizeCommunityEndpointModality(value);
        return {
            ...current,
            modality,
            inputModalities: normalizeCommunityEndpointInputModalities(
                current.inputModalities,
                modality,
            ),
            // Targets must match the modality; the old choices no longer can.
            fallbacks: [],
            capabilities: modality === "text" ? current.capabilities : [],
            contextLength: modality === "text" ? current.contextLength : "",
        };
    }
    const next = { ...current, [key]: value };
    if (
        !isEdit &&
        key === "upstreamModel" &&
        (!current.name.trim() || current.name === current.upstreamModel)
    ) {
        next.name = value;
    }
    return next;
}

export function providerModelHelper(
    modelOptions: string[],
    modelListState: ActionState,
): string {
    if (modelListState.status === "loading") return "Fetching /models…";
    if (modelListState.status === "error") {
        return modelListState.message || "Model list fetch failed";
    }
    if (modelListState.status === "success") {
        return `${modelOptions.length} models loaded. Pick one or type any model id.`;
    }
    return "Sent as the OpenAI model value. Fetch models or type any model id.";
}

export async function readError(
    response: Pick<Response, "statusText" | "text">,
): Promise<string> {
    const fallback = response.statusText || "Request failed";
    try {
        const text = await response.text();
        if (!text) return fallback;
        try {
            const body = JSON.parse(text) as {
                message?: unknown;
                error?: unknown;
            };
            if (typeof body.message === "string") return body.message;
            if (
                body.error &&
                typeof body.error === "object" &&
                "message" in body.error
            ) {
                const detail = validationDetail(body.error);
                return typeof body.error.message === "string"
                    ? [body.error.message, detail].filter(Boolean).join(": ")
                    : detail || fallback;
            }
            if (typeof body.error === "string") return body.error;
        } catch {
            return text;
        }
        return text;
    } catch {
        return fallback;
    }
}

function validationDetail(error: object): string | null {
    if (
        !("details" in error) ||
        !error.details ||
        typeof error.details !== "object"
    ) {
        return null;
    }
    const { fieldErrors } = error.details as {
        fieldErrors?: Record<string, string[]>;
    };
    const [field, messages] = Object.entries(fieldErrors ?? {})[0] ?? [];
    return field && messages?.length
        ? `${field}: ${messages.join(", ")}`
        : null;
}
