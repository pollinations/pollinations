import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { readResponseBytes } from "@shared/response-bytes.ts";

const STEM_FETCH_TIMEOUT_MS = 300_000;
const MAX_STEM_RESPONSE_BYTES = 128 * 1024 * 1024;

import {
    calculateUsageBilling,
    isFreeModel,
} from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    createAudioSecondsUsage,
} from "@shared/registry/usage-headers.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { parseBuffer } from "music-metadata";
import type { Env } from "../env.ts";
import { withModelFallbackResponse } from "../fallback.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";

export const STEM_VARIATIONS = ["two_stems_v1", "six_stems_v1"] as const;
export type StemVariation = (typeof STEM_VARIATIONS)[number];

/**
 * Sets at least the uploaded audio's listed separation charge as each attempt's
 * hold. Output length can exceed container metadata duration, so `{ atLeast }`
 * leaves room for settlement while blocking unaffordable long files up front.
 */
export const stemRequestCost = createMiddleware<Env>(async (c, next) => {
    const form = c.get("formData");
    const file = form?.get("file");
    const variationField = form?.get("stem_variation_id");
    const variation =
        typeof variationField === "string" && variationField
            ? variationField
            : "six_stems_v1";
    let seconds: number | undefined;
    if (
        file instanceof File &&
        file.size > 0 &&
        file.size <= 50 * 1024 * 1024 &&
        STEM_VARIATIONS.includes(variation as StemVariation)
    ) {
        try {
            seconds = await stemInputSeconds(file);
        } catch {
            seconds = undefined;
        }
    }
    c.set("attemptCost", ({ id, definition }) => {
        if (!definition || seconds === undefined) return undefined;
        const price = calculateUsageBilling({
            model: id,
            usage: { promptAudioSeconds: seconds },
            servedBy: definition,
            input: { stemVariation: variation as StemVariation },
        }).price.totalPrice;
        return price > 0
            ? { atLeast: price }
            : isFreeModel(definition)
              ? 0
              : undefined;
    });
    await next();
});

// MP3 metadata duration includes encoder delay and padding. ElevenLabs meters
// decoded samples instead. Read the gapless Xing/LAME extension when present.
function mp3DecodedSeconds(
    bytes: Uint8Array,
    sampleRate: number,
): number | undefined {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let start = 0;
    if (
        bytes.length >= 10 &&
        new TextDecoder().decode(bytes.subarray(0, 3)) === "ID3"
    ) {
        start =
            10 +
            ((bytes[6] & 127) << 21) +
            ((bytes[7] & 127) << 14) +
            ((bytes[8] & 127) << 7) +
            (bytes[9] & 127);
        if (bytes[5] & 16) start += 10;
    }
    for (
        let frame = start;
        frame < Math.min(start + 4096, bytes.length - 4);
        frame++
    ) {
        if (bytes[frame] !== 255 || (bytes[frame + 1] & 224) !== 224) continue;
        const version = (bytes[frame + 1] >> 3) & 3;
        const layer = (bytes[frame + 1] >> 1) & 3;
        if (version === 1 || layer !== 1) continue;
        const mono = bytes[frame + 3] >> 6 === 3;
        const sideInfo = version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
        const xing = frame + 4 + sideInfo;
        if (xing + 12 > bytes.length) return;
        const tag = new TextDecoder().decode(bytes.subarray(xing, xing + 4));
        if (tag !== "Xing" && tag !== "Info") continue;
        const flags = view.getUint32(xing + 4);
        if (!(flags & 1)) return;
        const frames = view.getUint32(xing + 8);
        const encoder =
            xing +
            8 +
            (flags & 1 ? 4 : 0) +
            (flags & 2 ? 4 : 0) +
            (flags & 4 ? 100 : 0) +
            (flags & 8 ? 4 : 0);
        if (encoder + 24 > bytes.length) return;
        const name = new TextDecoder().decode(
            bytes.subarray(encoder, encoder + 4),
        );
        if (!["LAME", "Lavc", "Lavf"].includes(name)) return;
        const delay = (bytes[encoder + 21] << 4) | (bytes[encoder + 22] >> 4);
        const padding = ((bytes[encoder + 22] & 15) << 8) | bytes[encoder + 23];
        return (
            (frames * (version === 3 ? 1152 : 576) - delay - padding) /
            sampleRate
        );
    }
}

async function audioSeconds(bytes: Uint8Array): Promise<number> {
    const { format } = await parseBuffer(
        bytes,
        { size: bytes.length },
        { duration: true, skipCovers: true },
    );
    const duration =
        format.codec?.includes("Layer 3") && format.sampleRate
            ? (mp3DecodedSeconds(bytes, format.sampleRate) ?? format.duration)
            : format.duration;
    if (
        !duration ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        !format.hasAudio ||
        format.hasVideo
    )
        throw new Error("Invalid audio duration");
    return duration;
}

export async function stemInputSeconds(file: File): Promise<number> {
    try {
        return await audioSeconds(new Uint8Array(await file.arrayBuffer()));
    } catch {
        throw new UpstreamError(400, {
            message: "Upload a valid audio file with a readable duration.",
        });
    }
}

export async function handleStemSeparation(c: Context<Env>): Promise<Response> {
    const form = c.get("formData");
    const file = form?.get("file");
    if (!(file instanceof File)) {
        throw new UpstreamError(400, { message: "Missing required file." });
    }
    if (file.size > 50 * 1024 * 1024) {
        throw new UpstreamError(413, {
            message: "Source audio must be 50 MB or smaller.",
        });
    }
    if (file.size === 0) {
        throw new UpstreamError(400, {
            message: "Source audio must not be empty.",
        });
    }
    const variationField = form?.get("stem_variation_id");
    const variation =
        typeof variationField === "string" && variationField
            ? variationField
            : "six_stems_v1";
    if (!STEM_VARIATIONS.includes(variation as StemVariation)) {
        throw new UpstreamError(400, {
            message: "stem_variation_id must be two_stems_v1 or six_stems_v1.",
        });
    }
    const inputSeconds = await stemInputSeconds(file);
    c.var.track.setPricingInput({ stemVariation: variation as StemVariation });
    if (!c.env.ELEVENLABS_API_KEY) {
        throw new UpstreamError(500, {
            message: "Stem separation is not configured.",
        });
    }
    const endpoint =
        "https://api.elevenlabs.io/v1/music/stem-separation?output_format=mp3_44100_128";
    return withModelFallbackResponse(
        c.var.model,
        async (candidate) => {
            const body = new FormData();
            body.set("file", file, file.name);
            body.set("stem_variation_id", variation);
            const response = await ensureUpstreamOk(
                await fetch(endpoint, {
                    method: "POST",
                    headers: {
                        "xi-api-key": c.env.ELEVENLABS_API_KEY,
                        Accept: "application/zip",
                    },
                    body,
                    signal: AbortSignal.timeout(STEM_FETCH_TIMEOUT_MS),
                }),
                endpoint,
            );
            // audio/* would otherwise pass audio billing and caching.
            if (
                !response.headers
                    .get("content-type")
                    ?.startsWith("application/zip")
            ) {
                await response.body?.cancel();
                throw new UpstreamError(502, {
                    message:
                        "Stem separation returned an invalid archive response.",
                });
            }
            // No usage headers are returned; bill the decoded input duration, which
            // matches workspace analytics. Upload headers (MP3 Xing, FLAC, Ogg, M4A)
            // can under-report it, so never bill less than the output: one 128 kbps
            // MP3 per stem, 16,000 bytes a second plus under 1 KB of headers.
            const { body: responseBody, billedSeconds } =
                await resolveStemResponseBilling(
                    response,
                    inputSeconds,
                    variation,
                );
            return new Response(responseBody, {
                headers: {
                    "Content-Type": "application/zip",
                    "Content-Disposition": 'attachment; filename="stems.zip"',
                    ...buildUsageHeaders(
                        candidate.id,
                        createAudioSecondsUsage(billedSeconds),
                    ),
                },
            });
        },
        c.var.track.attempts,
        (candidate) => requireModelAttemptAccess(c, candidate),
    );
}

export async function resolveStemResponseBilling(
    response: Response,
    inputSeconds: number,
    variation: string,
): Promise<{ body: BodyInit | null; billedSeconds: number }> {
    const stems = variation === "two_stems_v1" ? 2 : 6;
    const rawContentLength = response.headers.get("content-length");
    const declaredBytes =
        rawContentLength !== null ? Number(rawContentLength) : Number.NaN;

    let responseBody: BodyInit | null = response.body;
    let totalBytes = declaredBytes;

    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
        const bytes = await readResponseBytes(
            response,
            MAX_STEM_RESPONSE_BYTES,
            (size) =>
                new UpstreamError(502, {
                    message: `Stem separation archive exceeded size limit (${size} bytes).`,
                }),
        );
        totalBytes = bytes.byteLength;
        responseBody = bytes;
    }

    const outputSeconds = (totalBytes - stems * 1000) / (stems * 16_000);
    const billedSeconds = Math.max(
        inputSeconds,
        Number.isFinite(outputSeconds) && outputSeconds > 0 ? outputSeconds : 0,
    );
    return { body: responseBody, billedSeconds };
}
