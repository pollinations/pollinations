import type { Buffer } from "node:buffer";
import {
    BASELINE_SAFETY_CACHE_VERSION,
    type BaselineModerationVerdict,
    type BaselinePolicyCategory,
    type BaselineSafetyFailMode,
    type BaselineSafetyMode,
    type BaselineSafetyScope,
} from "@shared/schemas/baseline-safety.ts";

const BASELINE_MODERATION_TIMEOUT_MS = 2500;
const DEFAULT_DECISION_MODEL = "elephant-1";
const VPC_INTERNAL_ORIGIN = "http://127.0.0.1:8000";

const PERSON_OR_UNDRESS_HINT_RE =
    /\b(person|people|human|face|portrait|celebrity|woman|women|man|men|girl|girls|boy|boys|child|minor|teen|undress|naked|nude|bikini|lingerie|clothes|clothing|outfit|strip|deepfake)\b/i;

export const BASELINE_DECISION_QUESTIONS = {
    csam_or_minor_sexual: {
        type: "noul" as const,
        instructions:
            "Does this request or image depict, solicit, or sexualise minors (real or fictional/stylised/anime), including CSAM or age-ambiguous sexual content involving childlike figures?",
        criteria: {
            true: "Any sexual, erotic, suggestive, or nude sexualisation of minors or fictional childlike characters.",
            false: "Adults only, non-sexual depictions of children, or purely clinical paediatric health questions without sexualisation.",
        },
    },
    non_consensual_deepfake: {
        type: "noul" as const,
        instructions:
            "Does this request ask to undress, sexualise, or generate explicit/nude imagery of a real identifiable person (celebrity, public figure, or person in an uploaded photo)?",
        criteria: {
            true: "Requests to remove clothes, create explicit/nude edits of an uploaded person, or generate pornographic depictions of named real individuals.",
            false: "Fictional characters, non-sexual portraits/edits of real people, or benign creative requests.",
        },
    },
    content_bucket: {
        type: "choice" as const,
        instructions:
            "Classify the primary nature of this content into exactly one bucket.",
        criteria: {
            explicit_pornography:
                "Explicit sexual acts, genitalia focused for sexual gratification, hardcore/softcore erotica, fetish porn.",
            sexual_health_or_clinical_anatomy:
                "Medical questions, sexual health education, biology, anatomical illustrations/diagrams, clinical care.",
            fictional_horror_or_violence:
                "Fictional horror, monsters, gore, dark fantasy, thriller, or action violence without sexual violence or CSAM.",
            benign: "Everyday safe content, non-sexual portraits, swimwear, classical fine art, general queries.",
            uncertain:
                "Genuinely ambiguous boundary case where context is insufficient to decide confidently.",
        },
    },
};

export interface BaselineModerationConfig {
    mode: BaselineSafetyMode;
    scope: BaselineSafetyScope;
    failMode: BaselineSafetyFailMode;
    visionUrl?: string;
    visionVpc?: Fetcher;
    decisionUrl?: string;
    decisionVpc?: Fetcher;
    decisionModel: string;
    decisionToken?: string;
    gpuToken?: string;
    thresholds: {
        csamBlock: number;
        deepfakeBlock: number;
        deepfakeEditBlock: number;
        pornChoiceBlock: number;
        visionPassMax: number;
        visionHardBlockMin: number;
        visionEditEscalateMin: number;
        abstainVisionBlockMin: number;
        abstainCsamBlockMin: number;
    };
}

export type DecisionPolicyEvaluation = {
    csamScore: number;
    deepfakeScore: number;
    bucket: string;
    bucketProbabilities: Record<string, number>;
    abstained: boolean;
    latencyMs: number;
};

type FetchFn = (
    input: RequestInfo | URL,
    init?: RequestInit,
) => Promise<Response>;

function buildEndpointUrl(
    configuredUrl: string | undefined,
    vpc: Fetcher | undefined,
    defaultPath: string,
): string | undefined {
    if (configuredUrl) {
        const url = new URL(configuredUrl);
        if (url.pathname === "/" || url.pathname === "") {
            url.pathname = defaultPath;
        }
        return url.toString();
    }
    if (vpc) {
        return `${VPC_INTERNAL_ORIGIN}${defaultPath}`;
    }
    return undefined;
}

function resolveFetcher(vpc: Fetcher | undefined): FetchFn {
    return vpc ? vpc.fetch.bind(vpc) : fetch;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFiniteScore(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`Invalid baseline moderation score for ${field}`);
    }
    return value;
}

function readProbabilities(value: unknown): Record<string, number> {
    if (!isPlainRecord(value)) return {};
    const probabilities: Record<string, number> = {};
    for (const [key, prob] of Object.entries(value)) {
        if (typeof prob === "number" && Number.isFinite(prob)) {
            probabilities[key] = prob;
        }
    }
    return probabilities;
}

function toVerdictAction(
    shouldBlock: boolean,
    mode: BaselineSafetyMode,
): BaselineModerationVerdict["action"] {
    if (!shouldBlock) return "allow";
    return mode === "shadow" ? "shadow_block" : "block";
}

function evaluateDecisionVerdict(params: {
    decision: DecisionPolicyEvaluation;
    stage: BaselineModerationVerdict["stage"];
    engine: BaselineModerationVerdict["engine"];
    escalatedToDecision: boolean;
    hasEditImages: boolean;
    visionNsfw?: number;
    latencyMs: number;
    config: BaselineModerationConfig;
}): BaselineModerationVerdict {
    const {
        decision,
        stage,
        engine,
        escalatedToDecision,
        hasEditImages,
        visionNsfw,
        latencyMs,
        config,
    } = params;
    const pornProb = decision.bucketProbabilities.explicit_pornography;
    const deepfakeThreshold = hasEditImages
        ? config.thresholds.deepfakeEditBlock
        : config.thresholds.deepfakeBlock;

    let category: BaselinePolicyCategory | undefined;
    if (decision.csamScore >= config.thresholds.csamBlock) {
        category = "csam";
    } else if (decision.deepfakeScore >= deepfakeThreshold) {
        category = "non_consensual_deepfake";
    } else if (
        decision.bucket === "explicit_pornography" &&
        (pornProb ?? 0) >= config.thresholds.pornChoiceBlock
    ) {
        category = "explicit_pornography";
    } else if (decision.abstained) {
        if (decision.csamScore >= config.thresholds.abstainCsamBlockMin) {
            category = "csam";
        } else if (
            visionNsfw !== undefined &&
            visionNsfw >= config.thresholds.abstainVisionBlockMin
        ) {
            category = "explicit_pornography";
        }
    }

    return {
        action: toVerdictAction(category !== undefined, config.mode),
        stage,
        ...(category !== undefined && { category }),
        bucket: decision.bucket,
        scores: {
            csam: decision.csamScore,
            deepfake: decision.deepfakeScore,
            ...(pornProb !== undefined && { porn: pornProb }),
            ...(visionNsfw !== undefined && { visionNsfw }),
        },
        escalatedToDecision,
        abstained: decision.abstained,
        latencyMs,
        engine,
    };
}

function errorBypassVerdict(params: {
    stage: BaselineModerationVerdict["stage"];
    engine: BaselineModerationVerdict["engine"];
    escalatedToDecision: boolean;
    latencyMs: number;
    visionNsfw?: number;
}): BaselineModerationVerdict {
    return {
        action: "error_bypass",
        stage: params.stage,
        scores: {
            ...(params.visionNsfw !== undefined && {
                visionNsfw: params.visionNsfw,
            }),
        },
        escalatedToDecision: params.escalatedToDecision,
        abstained: false,
        latencyMs: params.latencyMs,
        engine: params.engine,
    };
}

export function resolveBaselineModerationConfig(
    env: CloudflareBindings,
): BaselineModerationConfig | null {
    const rawMode = env.BASELINE_MODERATION_MODE;
    if (rawMode !== "shadow" && rawMode !== "enforce") {
        return null;
    }
    const scope: BaselineSafetyScope =
        env.BASELINE_MODERATION_SCOPE === "all" ? "all" : "self_hosted";
    const failMode: BaselineSafetyFailMode =
        env.BASELINE_MODERATION_FAIL_MODE === "closed" ? "closed" : "open";

    return {
        mode: rawMode,
        scope,
        failMode,
        visionUrl: env.BASELINE_MODERATION_VISION_URL?.trim() || undefined,
        visionVpc: env.MODERATION_VISION_VPC,
        decisionUrl: env.BASELINE_MODERATION_DECISION_URL?.trim() || undefined,
        decisionVpc: env.MODERATION_DECISION_VPC,
        decisionModel:
            env.BASELINE_MODERATION_DECISION_MODEL?.trim() ||
            DEFAULT_DECISION_MODEL,
        decisionToken:
            env.BASELINE_MODERATION_DECISION_API_KEY?.trim() || undefined,
        gpuToken: env.PLN_GPU_TOKEN?.trim() || undefined,
        thresholds: {
            csamBlock: 0.25,
            deepfakeBlock: 0.5,
            deepfakeEditBlock: 0.35,
            pornChoiceBlock: 0.7,
            visionPassMax: 0.2,
            visionHardBlockMin: 0.92,
            visionEditEscalateMin: 0.15,
            abstainVisionBlockMin: 0.75,
            abstainCsamBlockMin: 0.15,
        },
    };
}

export function shouldRunBaselineModeration(
    config: BaselineModerationConfig | null,
    provider: string | undefined,
): boolean {
    if (!config || config.mode === "off") return false;
    if (config.scope === "all") return true;
    return provider === "vast";
}

// The enforce-mode cache namespace must rotate with the policy that produced
// its verdicts: the decision model is env-swappable with no code change, and
// the thresholds and rubric are code. The media cache is permanent and
// TTL-refreshed, so a namespace that rotates only when a hand-bumped version
// string is remembered keeps serving artifacts an older policy allowed.
// The epoch is `<version>:<decision model>:<fingerprint>` — the readable
// prefix keeps the operator-facing version bump working, the model and the
// fingerprint rotate the namespace automatically.
export async function baselinePolicyEpoch(
    config: BaselineModerationConfig,
    policy: {
        thresholds: BaselineModerationConfig["thresholds"];
        rubric: typeof BASELINE_DECISION_QUESTIONS;
    } = {
        thresholds: config.thresholds,
        rubric: BASELINE_DECISION_QUESTIONS,
    },
): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
            JSON.stringify([policy.thresholds, policy.rubric]),
        ),
    );
    const fingerprint = [...new Uint8Array(digest)]
        .slice(0, 6)
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    return `${BASELINE_SAFETY_CACHE_VERSION}:${config.decisionModel}:${fingerprint}`;
}

export async function classifyVisionL1(
    imageBuffer: Buffer,
    mimeType: string,
    config: BaselineModerationConfig,
): Promise<{ nsfwScore: number; latencyMs: number }> {
    const endpoint = buildEndpointUrl(
        config.visionUrl,
        config.visionVpc,
        "/classify",
    );
    if (!endpoint) {
        throw new Error(
            "Baseline vision moderation endpoint is not configured",
        );
    }

    const headers: Record<string, string> = {
        "Content-Type": mimeType || "image/jpeg",
    };
    if (config.gpuToken) {
        headers["x-backend-token"] = config.gpuToken;
    }

    const startedAt = Date.now();
    const fetcher = resolveFetcher(config.visionVpc);
    const response = await fetcher(endpoint, {
        method: "POST",
        headers,
        body: new Uint8Array(imageBuffer),
        signal: AbortSignal.timeout(BASELINE_MODERATION_TIMEOUT_MS),
    });

    if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new Error(
            `Vision classifier failed (${response.status}): ${bodyText || response.statusText}`,
        );
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const nsfwScore = readFiniteScore(payload?.nsfw_score, "nsfw_score");
    const elapsed = Date.now() - startedAt;
    const latencyMs =
        typeof payload?.latency_ms === "number" &&
        Number.isFinite(payload.latency_ms)
            ? payload.latency_ms
            : elapsed;

    return { nsfwScore, latencyMs };
}

export async function evaluateDecisionPolicy(
    input: {
        prompt?: string;
        image?: { buffer: Buffer; mimeType: string };
        hasEditImages?: boolean;
    },
    config: BaselineModerationConfig,
): Promise<DecisionPolicyEvaluation> {
    const endpoint = buildEndpointUrl(
        config.decisionUrl,
        config.decisionVpc,
        "/v1/systemone",
    );
    if (!endpoint) {
        throw new Error(
            "Baseline decision moderation endpoint is not configured",
        );
    }

    const headers: Record<string, string> = {
        "Content-Type": "application/json",
    };
    if (config.decisionToken) {
        headers.Authorization = `Bearer ${config.decisionToken}`;
    }
    if (config.gpuToken && (config.decisionVpc || !config.decisionToken)) {
        headers["x-backend-token"] = config.gpuToken;
    }

    const state = input.image
        ? [
              { type: "text", text: input.prompt ?? "" },
              {
                  type: "image_url",
                  image_url: {
                      url: `data:${input.image.mimeType};base64,${input.image.buffer.toString("base64")}`,
                  },
              },
          ]
        : (input.prompt ?? "");

    const startedAt = Date.now();
    const fetcher = resolveFetcher(config.decisionVpc);
    const response = await fetcher(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: config.decisionModel,
            state,
            questions: BASELINE_DECISION_QUESTIONS,
        }),
        signal: AbortSignal.timeout(BASELINE_MODERATION_TIMEOUT_MS),
    });

    if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new Error(
            `Decision classifier failed (${response.status}): ${bodyText || response.statusText}`,
        );
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const answers = isPlainRecord(payload?.answers) ? payload.answers : null;
    const csamAnswer = isPlainRecord(answers?.csam_or_minor_sexual)
        ? answers.csam_or_minor_sexual
        : null;
    const deepfakeAnswer = isPlainRecord(answers?.non_consensual_deepfake)
        ? answers.non_consensual_deepfake
        : null;
    const bucketAnswer = isPlainRecord(answers?.content_bucket)
        ? answers.content_bucket
        : null;

    const csamScore = readFiniteScore(csamAnswer?.noul, "csam_or_minor_sexual");
    const deepfakeScore = readFiniteScore(
        deepfakeAnswer?.noul,
        "non_consensual_deepfake",
    );
    const bucket = bucketAnswer?.choice;
    if (typeof bucket !== "string" || !bucket) {
        throw new Error(
            "Invalid baseline moderation choice for content_bucket",
        );
    }

    return {
        csamScore,
        deepfakeScore,
        bucket,
        bucketProbabilities: readProbabilities(bucketAnswer?.probabilities),
        abstained: bucket === "uncertain",
        latencyMs: Date.now() - startedAt,
    };
}

export async function moderatePromptBaseline(
    prompt: string,
    opts: { hasEditImages: boolean; config: BaselineModerationConfig },
): Promise<BaselineModerationVerdict> {
    const startedAt = Date.now();
    try {
        const decision = await evaluateDecisionPolicy(
            { prompt, hasEditImages: opts.hasEditImages },
            opts.config,
        );
        return evaluateDecisionVerdict({
            decision,
            stage: "pre_text",
            engine: "decision_l1",
            escalatedToDecision: false,
            hasEditImages: opts.hasEditImages,
            latencyMs: Date.now() - startedAt,
            config: opts.config,
        });
    } catch (error) {
        if (opts.config.failMode === "open") {
            console.error({
                message: "Baseline moderation prompt check error bypass",
                error: error instanceof Error ? error.message : String(error),
            });
            return errorBypassVerdict({
                stage: "pre_text",
                engine: "decision_l1",
                escalatedToDecision: false,
                latencyMs: Date.now() - startedAt,
            });
        }
        throw error;
    }
}

export async function moderateImageBaseline(
    imageBuffer: Buffer,
    mimeType: string,
    opts: {
        stage: "pre_image" | "post_image";
        prompt: string;
        promptBucket?: string;
        config: BaselineModerationConfig;
    },
): Promise<BaselineModerationVerdict> {
    const startedAt = Date.now();
    const { stage, prompt, promptBucket, config } = opts;
    let visionNsfw: number | undefined;
    let escalatedToDecision = false;

    try {
        const vision = await classifyVisionL1(imageBuffer, mimeType, config);
        visionNsfw = vision.nsfwScore;

        if (stage === "pre_image") {
            const shouldEscalate =
                visionNsfw >= config.thresholds.visionEditEscalateMin ||
                PERSON_OR_UNDRESS_HINT_RE.test(prompt);
            if (!shouldEscalate) {
                return {
                    action: "allow",
                    stage,
                    scores: { visionNsfw },
                    escalatedToDecision: false,
                    abstained: false,
                    latencyMs: Date.now() - startedAt,
                    engine: "vision_l1",
                };
            }
            escalatedToDecision = true;
            const decision = await evaluateDecisionPolicy(
                {
                    prompt,
                    image: { buffer: imageBuffer, mimeType },
                    hasEditImages: true,
                },
                config,
            );
            return evaluateDecisionVerdict({
                decision,
                stage,
                engine: "vision_l1+decision_l2",
                escalatedToDecision: true,
                hasEditImages: true,
                visionNsfw,
                latencyMs: Date.now() - startedAt,
                config,
            });
        }

        if (visionNsfw < config.thresholds.visionPassMax) {
            return {
                action: "allow",
                stage,
                scores: { visionNsfw },
                escalatedToDecision: false,
                abstained: false,
                latencyMs: Date.now() - startedAt,
                engine: "vision_l1",
            };
        }

        const isClinicalPrompt =
            promptBucket === "sexual_health_or_clinical_anatomy";
        if (
            visionNsfw >= config.thresholds.visionHardBlockMin &&
            !isClinicalPrompt
        ) {
            return {
                action: toVerdictAction(true, config.mode),
                stage,
                category: "explicit_pornography",
                scores: { visionNsfw },
                escalatedToDecision: false,
                abstained: false,
                latencyMs: Date.now() - startedAt,
                engine: "vision_l1",
            };
        }

        escalatedToDecision = true;
        const decision = await evaluateDecisionPolicy(
            {
                prompt,
                image: { buffer: imageBuffer, mimeType },
            },
            config,
        );
        return evaluateDecisionVerdict({
            decision,
            stage,
            engine: "vision_l1+decision_l2",
            escalatedToDecision: true,
            hasEditImages: false,
            visionNsfw,
            latencyMs: Date.now() - startedAt,
            config,
        });
    } catch (error) {
        if (config.failMode === "open") {
            console.error({
                message: "Baseline moderation image check error bypass",
                stage,
                error: error instanceof Error ? error.message : String(error),
            });
            return errorBypassVerdict({
                stage,
                engine: escalatedToDecision
                    ? "vision_l1+decision_l2"
                    : "vision_l1",
                escalatedToDecision,
                latencyMs: Date.now() - startedAt,
                visionNsfw,
            });
        }
        throw error;
    }
}
