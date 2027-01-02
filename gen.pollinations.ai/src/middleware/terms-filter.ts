import { Buffer } from "node:buffer";
import { isLegacyApiKey } from "@shared/billing/internal-automation.ts";
import { UpstreamError } from "@shared/error.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "@/image/utils/contentModeration.ts";
import { bufferToUint8Array } from "@/image/utils/imageDownload.ts";
import { fetchUserImage, MAX_IMAGE_SIZE } from "../userImage.ts";
import type { GenerationCacheEnv } from "./generation-cache.ts";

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
export const TERMS_FILTER_VERSION = "2027-01-02";
export const TERMS_HEADER = "x-terms-checked";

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

// A network exception may quote a signed URL, headers or response data.
function errorText(error: unknown): string {
    if (
        error instanceof Error &&
        /^(Checker returned [0-9]{3}|Image checker returned incomplete evidence)$/.test(
            error.message,
        )
    )
        return error.message;
    return "Checker unavailable";
}

function checkerUrl(c: Context<Env>): URL {
    const url = new URL(c.env.TERMS_CHECK_URL ?? "");
    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        !c.env.TERMS_CHECK_TOKEN?.trim()
    ) {
        throw new Error("Missing checker configuration");
    }
    return url;
}

function askChecker(c: Context<Env>, path: string, init: RequestInit) {
    return fetch(new URL(path, checkerUrl(c)), {
        ...init,
        redirect: "manual",
        headers: { Authorization: `Bearer ${c.env.TERMS_CHECK_TOKEN}` },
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
    // Retry only the check, using the same bytes. Never resubmit the generation.
    const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    const send = () =>
        askChecker(c, "/image", {
            method: "POST",
            body: bufferToUint8Array(image),
            signal,
        });
    // A single short retry can recover a lost connection or a busy host.
    // Authorization failures and invalid evidence must never be retried.
    let response = await send().catch(() => undefined);
    if (
        (!response || [502, 503, 504].includes(response.status)) &&
        !signal.aborted &&
        filterMode(c) === "block"
    ) {
        await response?.body?.cancel();
        await scheduler.wait(200, { signal });
        response = await send();
    }
    if (!response) throw new Error("Checker unavailable");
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
        // Marqo routes before rounding. Exactly 0.1000 can occur on either side.
        (label === "not_run" ? nsfw > 0.1 : nsfw < 0.1) ||
        (asked ? !isScore(minor) : minor !== undefined)
    ) {
        throw new Error("Image checker returned incomplete evidence");
    }
    return { nsfw, label, minor };
}

type FilterContext = Pick<Context<GenerationCacheEnv>, "env" | "var">;
export function filterMode(c: FilterContext): "log" | "block" | undefined {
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

// Cache hits and async job downloads can outlive a policy change.
export function acceptsStoredImage(
    c: FilterContext,
    response: Response,
): boolean {
    return (
        !response.headers
            .get("content-type")
            ?.toLowerCase()
            .startsWith("image/") ||
        filterMode(c) !== "block" ||
        response.headers.get(TERMS_HEADER) === TERMS_FILTER_VERSION
    );
}

let healthyUntil = 0;
export function __resetCheckerStateForTests() {
    healthyUntil = 0;
}

/** Check on cold start and after inactivity or a failed check. */
export async function requireImageCheck(c: Context<Env>): Promise<void> {
    if (filterMode(c) !== "block") return;
    try {
        checkerUrl(c);
        if (healthyUntil > Date.now()) return;
        const response = await askChecker(c, "/health", {
            signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        if (
            response.ok &&
            (await response.json<{ images?: unknown }>()).images === true
        ) {
            healthyUntil = Date.now() + 5000;
            return;
        }
        await response.body?.cancel();
    } catch {
        /* Treat any invalid or missing health result as an outage. */
    }
    throw unavailable(c);
}

/** Check exactly the bytes an edit will consume, even if its URL changes. */
export async function checkedSources(
    c: Context<Env>,
    sources: string[],
): Promise<string[]> {
    const mode = filterMode(c);
    if (!mode || !sources.length) return sources;
    if (mode === "log") {
        // Observation cannot delay an edit, rewrite its inputs or reject it.
        c.executionCtx.waitUntil(
            checkSources(c, sources, false).catch(() => {
                console.error("Terms input check unavailable");
            }),
        );
        return sources;
    }
    return checkSources(c, sources, true);
}

async function checkSources(c: Context<Env>, sources: string[], pin: boolean) {
    const pinned: string[] = [];
    let remaining = MAX_IMAGE_SIZE;
    const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    for (const source of sources) {
        // Media already pins uploads by content and owner. Keep its immutable
        // URL so large multipart edits don't accumulate base64 copies in Gen.
        const stored = c.var.storedInputs?.has(source);
        const { bytes } = await fetchUserImage(source, {
            signal,
            maxBytes: stored ? MAX_IMAGE_SIZE : remaining,
        });
        const mime = detectImageMimeType(bytes);
        if (!mime)
            throw new UpstreamError(400, {
                message: "Unsupported edit image.",
            });
        const image = Buffer.from(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
        );
        await refuseBannedImage(c, image, "input");
        if (!stored) remaining -= bytes.byteLength;
        if (pin)
            pinned.push(
                stored
                    ? source
                    : `data:${mime};base64,${image.toString("base64")}`,
            );
    }
    return pinned;
}

export async function refuseBannedImage(
    c: Context<Env>,
    image: Buffer,
    stage: "input" | "output",
): Promise<void> {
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
                        stage,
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
        healthyUntil = 0;
        throw unavailable(c);
    }
    healthyUntil = Date.now() + 5000;
    if (blocked === "unreadable") {
        if (stage === "input")
            throw new UpstreamError(400, {
                message: "The supplied image could not be checked.",
            });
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
        message: `The ${stage === "input" ? "supplied" : "generated"} image is not allowed by our Terms of Service (${why}). If this is a mistake, contact hello@pollinations.ai with request ID ${c.var.requestId}.`,
        errorCode: CONTENT_POLICY_ERROR_CODE,
    });
}
