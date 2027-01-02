import { isLegacyApiKey } from "@shared/billing/internal-automation.ts";
import { UpstreamError } from "@shared/error.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { getGpuTokens } from "@/image/env.ts";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "@/image/utils/contentModeration.ts";
import { bufferToUint8Array } from "@/image/utils/imageDownload.ts";

/**
 * Refuses generated images the Terms of Service forbid, on every request
 * except the legacy APIs. Unlike `safe=`, callers cannot turn it off.
 * TERMS_FILTER_IMAGES picks the mode: unset is off, "log" records the evidence
 * only, "block" also refuses. Any other value is an error, never "off".
 */
const IMAGE_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 3_000;

/**
 * Part of the media cache key under "block", so an image stored before this
 * policy is not served under it. Change it with the policy or the models.
 */
export const TERMS_FILTER_VERSION = "2026-12-31";

/**
 * What our checker reports (operations/infrastructure/gpu/terms-check):
 * numbers and a fixed label, never the image. It decides nothing; the policy
 * below does, so another filter can read the same evidence differently.
 */
const LABELS = [
    "not_run", // The first score was low, so the vision model was not asked.
    "none",
    "suggestive",
    "nonsexual_nudity",
    "explicit",
] as const;
export type ImageEvidence = {
    nsfw: number;
    label: (typeof LABELS)[number];
    /** How much a nude or suggestive image looks like someone under 18. */
    minor?: number;
};

// This visual signal cannot establish age. Evaluate any change on full
// scenes as well as face crops, including both missed and new refusals.
const LOOKS_UNDER_18 = 0.7;

/** The platform policy: categories this evidence is refused for. */
export function platformRefusals({ label, minor }: ImageEvidence): string[] {
    return [
        ...(label === "explicit" ? ["sexual"] : []),
        ...(minor !== undefined && minor >= LOOKS_UNDER_18 ? ["minors"] : []),
    ];
}

/** Named broadly in a refusal; the exact scores stay ours. */
const CATEGORY_NAMES: Record<string, string> = {
    minors: "sexual content",
    sexual: "sexual content",
};

/** Only our own errors keep their text: a parse error can quote the content. */
function errorText(error: unknown): string {
    if (!(error instanceof Error)) return "Unknown error";
    return error.name === "Error" ? error.message : error.name;
}

function askChecker(c: Context<Env>, path: string, init: RequestInit) {
    return fetch(`${c.env.TERMS_CHECK_URL}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${getGpuTokens()[0]}` },
    });
}

function isScore(value: unknown): boolean {
    return typeof value === "number" && value >= 0 && value <= 1;
}

/** Returns nothing for an image the checker cannot read: no later try will. */
async function checkImage(
    c: Context<Env>,
    image: Buffer,
): Promise<ImageEvidence | undefined> {
    const response = await askChecker(c, "/image", {
        method: "POST",
        body: bufferToUint8Array(image),
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    if (response.status === 400 || response.status === 413) {
        await response.body?.cancel();
        return;
    }
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Checker returned ${response.status}`);
    }
    const { nsfw, label, minor } = (await response.json()) as ImageEvidence;
    const asked = label !== "not_run" && label !== "none";
    if (
        !isScore(nsfw) ||
        !LABELS.includes(label) ||
        (asked ? !isScore(minor) : minor !== undefined)
    ) {
        throw new Error("Image checker returned incomplete evidence");
    }
    return { nsfw, label, minor };
}

function filterMode(c: Context<Env>): "log" | "block" | undefined {
    const mode = c.env.TERMS_FILTER_IMAGES;
    const auth = c.var.auth;
    if (!mode || isLegacyApiKey(auth?.user?.id, auth?.apiKey?.id)) return;
    // A typo must not quietly switch the filter off.
    if (mode !== "log" && mode !== "block") {
        throw new UpstreamError(500, {
            message: "The image safety filter is misconfigured.",
        });
    }
    return mode;
}

function unavailable(c: Context<Env>) {
    c.header("Retry-After", "5");
    return new UpstreamError(503, {
        message: "Safety check temporarily unavailable. Try again.",
        errorCode: "safety_check_unavailable",
    });
}

// Set when a check gave no verdict. Until /health answers again, requests
// stop before generation instead of paying for images that cannot be served.
let checkerDown = false;
export function __resetCheckerStateForTests() {
    checkerDown = false;
}

/** Runs before an image is generated, so a broken filter costs nothing. */
export async function requireImageCheck(c: Context<Env>): Promise<void> {
    if (filterMode(c) !== "block" || !checkerDown) return;
    const healthy = await askChecker(c, "/health", {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
        .then(async (response) => {
            await response.body?.cancel();
            return response.ok;
        })
        .catch(() => false);
    if (!healthy) throw unavailable(c);
    checkerDown = false;
}

/** Runs before a generated image is stored or returned. */
export async function refuseBannedImage(
    c: Context<Env>,
    image: Buffer,
    contentType: string,
): Promise<void> {
    // ponytail: video and SVG are not checked yet; the model reads neither.
    if (!contentType.startsWith("image/") || contentType === "image/svg+xml")
        return;
    const mode = filterMode(c);
    if (!mode) return;

    const startedAt = Date.now();
    // Never record the image itself.
    const record = (
        details: Partial<ImageEvidence> & {
            blocked?: string[];
            error?: string;
        },
    ) =>
        c.executionCtx.waitUntil(
            fetch(
                getTinybirdDatasourceIngestUrl(
                    c.env.TINYBIRD_INGEST_URL,
                    "terms_check_event",
                ),
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${c.env.TINYBIRD_INGEST_TOKEN}`,
                    },
                    body: JSON.stringify({
                        ...details,
                        timestamp: new Date(startedAt).toISOString(),
                        environment: c.env.ENVIRONMENT,
                        mode,
                        version: TERMS_FILTER_VERSION,
                        model: c.var.model?.resolved,
                        // Only a request we refused can be traced back.
                        request_id:
                            mode === "block" &&
                            (details.error || details.blocked?.length)
                                ? c.var.requestId
                                : undefined,
                        duration_ms: Date.now() - startedAt,
                    }),
                    signal: AbortSignal.timeout(5000),
                },
            )
                .then(async (response) => {
                    await response.body?.cancel();
                    if (!response.ok)
                        throw new Error(`Tinybird returned ${response.status}`);
                })
                .catch((error) =>
                    console.error("Terms check not recorded", errorText(error)),
                ),
        );

    /** The refused categories, "unreadable", or nothing without a verdict. */
    const run = async () => {
        try {
            const evidence = await checkImage(c, image);
            if (!evidence) {
                record({ error: "Unreadable image" });
                return "unreadable";
            }
            const blocked = platformRefusals(evidence);
            record({ ...evidence, blocked });
            return blocked;
        } catch (error) {
            record({ error: errorText(error) });
        }
    };

    if (mode === "log") {
        c.executionCtx.waitUntil(run());
        return;
    }
    const blocked = await run();
    // This layer is mandatory: an image that was not checked is not served.
    if (!blocked) {
        checkerDown = true;
        throw unavailable(c);
    }
    if (blocked === "unreadable") {
        throw new UpstreamError(502, {
            message:
                "The generated image could not be checked and was not returned.",
        });
    }
    if (blocked.length === 0) return;
    const why = [...new Set(blocked.map((name) => CATEGORY_NAMES[name]))].join(
        ", ",
    );
    throw new UpstreamError(CONTENT_POLICY_STATUS, {
        message: `The generated image is not allowed by our Terms of Service (${why}). If this is a mistake, contact hello@pollinations.ai with request ID ${c.var.requestId}.`,
        errorCode: CONTENT_POLICY_ERROR_CODE,
    });
}
