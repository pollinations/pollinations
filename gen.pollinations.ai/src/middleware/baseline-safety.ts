import type { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";
import { UpstreamError } from "@shared/error.ts";
import {
    BASELINE_MODERATION_ACTION_HEADER,
    BASELINE_MODERATION_CATEGORY_HEADER,
    type BaselineModerationVerdict,
} from "@shared/schemas/baseline-safety.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import type { Env } from "@/env.ts";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "@/image/utils/contentModeration.ts";
import {
    type BaselineModerationConfig,
    moderateImageBaseline,
    moderatePromptBaseline,
    resolveBaselineModerationConfig,
    shouldRunBaselineModeration,
} from "@/utils/baseline-moderation.ts";

const MAX_TEXT_SCAN_CHARS = 32_000;

export type BaselineSafetyVariables = {
    baselineModerationVerdicts?: BaselineModerationVerdict[];
};

function computeInputFingerprint(
    c: Context<Env>,
    stage: BaselineModerationVerdict["stage"],
    modality: "text" | "image",
    prompt: string,
    imageBuffer?: Buffer,
): string | undefined {
    const secret = c.env.BETTER_AUTH_SECRET;
    if (!secret) return undefined;
    const imageHash = imageBuffer
        ? createHash("sha256").update(imageBuffer).digest("hex")
        : undefined;
    return createHmac("sha256", secret)
        .update("baseline-moderation:v1\0")
        .update(
            JSON.stringify([
                c.env.ENVIRONMENT,
                c.var.auth?.user?.id ?? "anonymous",
                c.var.model?.resolved,
                stage,
                modality,
                prompt,
                imageHash,
            ]),
        )
        .digest("hex");
}

function recordBaselineVerdict(
    c: Context<Env>,
    config: BaselineModerationConfig,
    modality: "text" | "image",
    verdict: BaselineModerationVerdict,
    inputFingerprint: string | undefined,
): void {
    const verdicts = c.get("baselineModerationVerdicts") ?? [];
    verdicts.push(verdict);
    c.set("baselineModerationVerdicts", verdicts);

    // Never pass raw prompts or image URLs to console or request logger.
    console.info({
        message: "Baseline moderation evaluation",
        environment: c.env.ENVIRONMENT,
        route: routePath(c),
        requestId: c.var.requestId,
        model: c.var.model?.resolved,
        provider: c.var.model?.definition.provider,
        mode: config.mode,
        stage: verdict.stage,
        modality,
        action: verdict.action,
        category: verdict.category,
        bucket: verdict.bucket,
        scores: verdict.scores,
        escalatedToDecision: verdict.escalatedToDecision,
        abstained: verdict.abstained,
        latencyMs: verdict.latencyMs,
        engine: verdict.engine,
        inputFingerprint,
    });
}

function throwIfBlocked(
    c: Context<Env>,
    verdict: BaselineModerationVerdict,
): void {
    if (verdict.action !== "block") return;
    c.header(BASELINE_MODERATION_ACTION_HEADER, "blocked");
    if (verdict.category) {
        c.header(BASELINE_MODERATION_CATEGORY_HEADER, verdict.category);
    }
    throw new UpstreamError(CONTENT_POLICY_STATUS, {
        errorCode: CONTENT_POLICY_ERROR_CODE,
        message: "Request rejected by content moderation policy.",
    });
}

function throwSafetyUnavailable(c: Context<Env>, error: unknown): never {
    const detail = error instanceof Error ? error.message : String(error);
    console.error({
        message: "Baseline moderation service failed",
        environment: c.env.ENVIRONMENT,
        route: routePath(c),
        requestId: c.var.requestId,
        model: c.var.model?.resolved,
        error: detail,
    });
    c.get("log")?.error("Baseline moderation service failed: {error}", {
        error: detail,
    });
    throw new HTTPException(503, {
        message: "Safety service temporarily unavailable",
    });
}

function resolveActiveConfig(
    c: Context<Env>,
    extraProviders: Array<string | undefined> = [],
): BaselineModerationConfig | null {
    const config = resolveBaselineModerationConfig(c.env);
    // Cover every provider the request can be served by, not just the
    // requested one: a community primary whose declared fallback is a
    // vast GPU is a vast generation once the primary fails over — the
    // same served-provider coverage the post-check applies, on the input
    // leg.
    const chainProviders = (
        c.var.model?.fallbackEntries ?? []
    ).map((entry) => entry.definition.provider);
    const providers = [
        c.var.model?.definition.provider,
        ...chainProviders,
        ...extraProviders,
    ];
    return providers.some((provider) =>
        shouldRunBaselineModeration(config, provider),
    )
        ? config
        : null;
}

export async function enforceImageBaselinePreCheck(
    c: Context<Env>,
    prompt: string,
    referenceImages: Array<{ buffer: Buffer; mimeType: string }>,
): Promise<{ promptBucket?: string }> {
    const config = resolveActiveConfig(c);
    if (!config) return {};

    // Cap what the moderation legs actually scan: the wired image path is
    // otherwise the one route that forwards unbounded prompt bytes — a
    // megabyte-scale prompt deterministically overruns the decision
    // worker (2.5 s AbortSignal or a 4xx/502), which under the default
    // open fail-mode degrades to an error_bypass verdict instead of the
    // policy decision a scanned window would have returned. Same window
    // convention as the text path (selectTextScanWindow keeps the last
    // MAX_TEXT_SCAN_CHARS); the fingerprint below still identifies the
    // full prompt.
    const scanPrompt =
        prompt.length > MAX_TEXT_SCAN_CHARS
            ? prompt.slice(-MAX_TEXT_SCAN_CHARS)
            : prompt;

    let promptVerdict: BaselineModerationVerdict;
    try {
        promptVerdict = await moderatePromptBaseline(scanPrompt, {
            hasEditImages: referenceImages.length > 0,
            config,
        });
    } catch (error) {
        throwSafetyUnavailable(c, error);
    }

    recordBaselineVerdict(
        c,
        config,
        "text",
        promptVerdict,
        computeInputFingerprint(c, "pre_text", "text", prompt),
    );
    throwIfBlocked(c, promptVerdict);

    if (referenceImages.length > 0) {
        let imageVerdicts: BaselineModerationVerdict[];
        try {
            imageVerdicts = await Promise.all(
                referenceImages.map((image) =>
                    moderateImageBaseline(image.buffer, image.mimeType, {
                        stage: "pre_image",
                        prompt: scanPrompt,
                        promptBucket: promptVerdict.bucket,
                        config,
                    }),
                ),
            );
        } catch (error) {
            throwSafetyUnavailable(c, error);
        }

        for (const [index, verdict] of imageVerdicts.entries()) {
            recordBaselineVerdict(
                c,
                config,
                "image",
                verdict,
                computeInputFingerprint(
                    c,
                    "pre_image",
                    "image",
                    prompt,
                    referenceImages[index].buffer,
                ),
            );
            throwIfBlocked(c, verdict);
        }
    }

    return { promptBucket: promptVerdict.bucket };
}

export async function enforceImageBaselinePostCheck(
    c: Context<Env>,
    prompt: string,
    promptBucket: string | undefined,
    imageBuffer: Buffer,
    mimeType: string,
    servedProvider?: string,
): Promise<void> {
    const config = resolveActiveConfig(c, [servedProvider]);
    if (!config) return;

    let verdict: BaselineModerationVerdict;
    try {
        verdict = await moderateImageBaseline(imageBuffer, mimeType, {
            stage: "post_image",
            prompt,
            promptBucket,
            config,
        });
    } catch (error) {
        throwSafetyUnavailable(c, error);
    }

    recordBaselineVerdict(
        c,
        config,
        "image",
        verdict,
        computeInputFingerprint(c, "post_image", "image", prompt, imageBuffer),
    );
    throwIfBlocked(c, verdict);
}

function selectTextScanWindow(texts: string[]): string {
    const nonEmpty = texts.filter((text) => text.trim().length > 0);
    if (nonEmpty.length === 0) return "";
    const joined = nonEmpty.join("\n\n");
    return joined.length > MAX_TEXT_SCAN_CHARS
        ? joined.slice(-MAX_TEXT_SCAN_CHARS)
        : joined;
}

export async function enforceTextBaselinePreCheck(
    c: Context<Env>,
    texts: string[],
): Promise<void> {
    const config = resolveActiveConfig(c);
    if (!config) return;

    const scanText = selectTextScanWindow(texts);
    if (!scanText) return;

    let verdict: BaselineModerationVerdict;
    try {
        verdict = await moderatePromptBaseline(scanText, {
            hasEditImages: false,
            config,
        });
    } catch (error) {
        throwSafetyUnavailable(c, error);
    }

    recordBaselineVerdict(
        c,
        config,
        "text",
        verdict,
        computeInputFingerprint(c, "pre_text", "text", scanText),
    );
    throwIfBlocked(c, verdict);
}
