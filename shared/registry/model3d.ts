import { defineCostVariants, matchResolution } from "./cost-variants";
import { receiptHold } from "./hold-usage";
import { mergeFallbacks } from "./merge-fallbacks";
import { MODEL3D_FALLBACKS } from "./model3d-fallbacks";
import type { ModelDefinition } from "./registry";

export const DEFAULT_3D_MODEL = "microsoft/trellis-2" as const;

export type Model3dName = keyof typeof MODEL3D_SERVICES;

const sandflow = {
    provider: "sandflow",
    publisher: "Sandflow",
    category: "3d",
    addedDate: new Date("2026-12-15").getTime(),
    priceMultiplier: 1,
    inputModalities: ["text", "image"],
    outputModalities: ["3d"],
} satisfies Partial<ModelDefinition>;
const freeSandflow = {
    ...sandflow,
    perUserRpm: 1,
    aliases: [],
    paidOnly: false,
    flatRate: true,
    maxReferenceImages: 1,
    cost: { completionImageTokens: 0 },
} satisfies Partial<ModelDefinition>;
const paidSandflow = {
    ...sandflow,
    perUserRpm: 2,
    aliases: [],
    paidOnly: true,
    flatRate: false,
    maxReferenceImages: 4,
    cost: {},
    billing: {
        resolveTotalCost: (_output, input) => input?.providerBilling?.units,
    },
} satisfies Partial<ModelDefinition>;

// completionImageTokens is reused here as a flat per-generation charge (not
// literal tokens) — same convention as image models — to avoid introducing a
// new UsageType, which would require new fields in
// shared/schemas/generation-event.ts and a Tinybird schema change.
const MODEL3D_BASE_SERVICES = {
    "inferenceport-ai/ip3d-v1.0": {
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort AI",
        category: "3d",
        addedDate: new Date("2026-12-27").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // One output mesh plus $0.03 per optional reference image.
            completionImageTokens: 0.49,
            promptImageTokens: 0.03,
        },
        ...defineCostVariants(
            {
                low: { completionImageTokens: 0.45 },
                high: { completionImageTokens: 0.59 },
            },
            matchResolution("low", "high"),
            {
                low: {
                    label: "Low resolution",
                    description: "Lower-cost output detail.",
                },
                high: {
                    label: "High resolution",
                    description: "Higher output detail.",
                },
            },
            "Medium resolution",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "Medium",
                        "low": "Low",
                        "high": "High",
                    },
                },
            ],
        ),
        title: "IP3D v1.0",
        description:
            "Generate a textured GLB from text and optional reference images with image planning and visual review.",
        inputModalities: ["text", "image"],
        outputModalities: ["3d"],
        maxReferenceImages: 4,
        resolutions: ["medium", "low", "high"],
    },
    "sandflow/dust-v1-9b": {
        ...freeSandflow,
        title: "Dust 9B",
        description:
            "Build a procedural mesh from text or one reference image.",
    },
    "sandflow/sand3d-instant-v1": {
        ...freeSandflow,
        title: "Sand3D Instant",
        description: "Create a GLB from text or one image at free effort.",
    },
    "sandflow/sand3d-instant-v1:paid": {
        ...paidSandflow,
        // Highest charge so far is $0.007.
        holdUsage: receiptHold(0.01),
        title: "Sand3D Instant (Paid)",
        description:
            "Guide a mesh with text and up to four images. Cost varies with usage.",
    },
    "sandflow/sand3d-object-v1": {
        ...paidSandflow,
        // Highest charge so far is $0.483.
        holdUsage: receiptHold(0.5),
        title: "Sand3D Object",
        description:
            "Iteratively refine a 3D object from text or reference images. Cost varies with usage.",
    },
    "stability-ai/triposr": {
        aliases: [],
        publisher: "Stability AI",
        provider: "inferenceport",
        category: "3d",
        addedDate: new Date("2026-12-10").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // InferencePort /v1/models list price (2026-11-01): $0.07 per
            // completed generation.
            completionImageTokens: 0.07,
        },
        title: "TripoSR",
        description:
            "Reconstruct a GLB mesh with vertex colors from one image.",
        inputModalities: ["image"],
        outputModalities: ["3d"],
        maxReferenceImages: 1,
    },
    "meshy/meshy-7.5": {
        aliases: [],
        provider: "fal",
        publisher: "Meshy",
        category: "3d",
        addedDate: new Date("2026-12-16").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        alpha: true,
        flatRate: true,
        cost: {
            // fal reports usage in $0.80 units for the text-to-3D endpoint.
            completionImageTokens: 0.8,
        },
        title: "Meshy 7.5",
        description: "Generate an untextured GLB mesh from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["3d"],
    },
    "tripo3d/p2": {
        aliases: [],
        provider: "fal",
        publisher: "Tripo",
        category: "3d",
        addedDate: new Date("2026-09-26").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        alpha: true,
        flatRate: true,
        cost: { completionImageTokens: 1.1 },
        title: "Tripo P2",
        description:
            "Describe an object to create a 3D mesh with materials that catch and reflect light.",
        inputModalities: ["text"],
        outputModalities: ["3d"],
    },
    "microsoft/trellis-2": {
        aliases: [
            "trellis-2-low",
            "trellis-2-medium",
            "trellis-2-high",
            "trellis-2",
        ],
        provider: "inferenceport",
        publisher: "Microsoft",
        category: "3d",
        addedDate: new Date("2026-06-24").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,

        cost: {
            completionImageTokens: 0.24,
        },
        ...defineCostVariants(
            {
                medium: { completionImageTokens: 0.29 },
                high: { completionImageTokens: 0.35 },
            },
            matchResolution("medium", "high"),
            {
                medium: {
                    label: "Medium resolution",
                    description: "Balanced output detail and generation cost.",
                },
                high: {
                    label: "High resolution",
                    description: "Maximum output detail.",
                },
            },
            "Low resolution",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "Low",
                        "medium": "Medium",
                        "high": "High",
                    },
                },
            ],
        ),
        title: "Trellis 2",
        description:
            "Turn one image into a 3D model and choose how much detail to keep.",
        inputModalities: ["image"],
        outputModalities: ["3d"],
        maxReferenceImages: 1,
        resolutions: ["low", "medium", "high"],
    },
    "nvidia/asset-harvester": {
        aliases: [],
        publisher: "NVIDIA",
        provider: "inferenceport",
        category: "3d",
        addedDate: new Date("2026-09-07").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // Account config and completed-job charge verified 2026-10-24.
            completionImageTokens: 0.07,
        },
        title: "Asset Harvester",
        description:
            "Turn one image into a 3D Gaussian splat, a scene made of soft, overlapping points.",
        inputModalities: ["image"],
        outputModalities: ["3d"],
        maxReferenceImages: 1,
    },
    "stability-ai/sf3d": {
        aliases: [],
        publisher: "Stability AI",
        provider: "inferenceport",
        category: "3d",
        addedDate: new Date("2026-12-10").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // InferencePort /v1/models list price (2026-11-01): $0.07 per
            // completed generation.
            completionImageTokens: 0.07,
        },
        title: "Stable Fast 3D",
        description: "Turn one image into a textured 3D mesh in GLB format.",
        inputModalities: ["image"],
        outputModalities: ["3d"],
        maxReferenceImages: 1,
    },
    "hyper3d/rodin-2.5": {
        aliases: ["rodin", "hyper3d-rodin"],
        provider: "fal",
        publisher: "Hyper3D",
        category: "3d",
        addedDate: new Date("2026-06-24").getTime(),
        priceMultiplier: 1,
        paidOnly: true, // fal.ai-served — restrict to paid balance
        flatRate: true,

        cost: {
            completionImageTokens: 0.1, // per generation
        },
        title: "Rodin Gen-2.5",
        description:
            "Create a textured 3D object from a written description or a reference image.",
        inputModalities: ["text", "image"],
        outputModalities: ["3d"],
        maxReferenceImages: 1,
    },
} as const satisfies Record<string, ModelDefinition>;

export const MODEL3D_SERVICES = mergeFallbacks(
    MODEL3D_BASE_SERVICES,
    MODEL3D_FALLBACKS,
);

export const getModel3dModelIds = (): string[] => Object.keys(MODEL3D_SERVICES);
