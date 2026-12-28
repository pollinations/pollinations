import { UpstreamError } from "@shared/error.ts";
import debug from "debug";
import { UserImageError } from "../../userImage.ts";
import { getImageEnv } from "../env.ts";
import { transformImage } from "./imageTransform.ts";

const logError = debug("pollinations:error");

const CONTENT_SAFETY_ENDPOINT =
    "https://myceli-prod-eastus.cognitiveservices.azure.com";
const CATEGORIES = ["Hate", "SelfHarm", "Sexual", "Violence"] as const;
const SEVERITIES = [0, 2, 4, 6];
const SEVERITY_THRESHOLD = 4;
// Azure's limit per call, in Unicode code points.
const MAX_TEXT_LENGTH = 10_000;
// Longer prompts are checked in parts that share this much text, so wording
// across a boundary is still read together.
const TEXT_OVERLAP = 1_000;
// Cloudflare Images codes for a file it can't read: not an image, over 100
// megapixels, unsupported format. Not 9523, which Workers also uses for outages.
// https://developers.cloudflare.com/images/reference/troubleshooting/
const UNREADABLE_IMAGE_CODES = [9412, 9413, 9520];

type ContentSafetyResults = {
    safe: boolean;
    violations: ContentViolation[];
    formattedViolations: string;
};

type ContentViolationCategory = (typeof CATEGORIES)[number];

type ContentViolation = {
    category: ContentViolationCategory;
    severity: number;
};

const SAFE_RESULT: ContentSafetyResults = {
    safe: true,
    violations: [],
    formattedViolations: "No violations detected",
};

function formatViolations(violations: ContentViolation[]): string {
    if (violations.length === 0) return "No violations detected";
    return violations
        .map(
            (violation) =>
                `${violation.category} (severity: ${violation.severity})`,
        )
        .join(", ");
}

/** Returns undefined unless Azure gave every category a valid rating. */
function readVerdict(body: unknown): ContentSafetyResults | undefined {
    const analysis = (body as { categoriesAnalysis?: unknown } | null)
        ?.categoriesAnalysis;
    if (!Array.isArray(analysis)) return undefined;

    const violations: ContentViolation[] = [];
    for (const category of CATEGORIES) {
        const severity = analysis.find(
            (entry) => entry?.category === category,
        )?.severity;
        if (!SEVERITIES.includes(severity)) return undefined;
        if (severity >= SEVERITY_THRESHOLD) {
            violations.push({ category, severity });
        }
    }

    return {
        safe: violations.length === 0,
        violations,
        formattedViolations: formatViolations(violations),
    };
}

function safetyCheckUnavailable(): UpstreamError {
    return new UpstreamError(503, {
        message:
            "The safety check is unavailable, so nothing was generated. Try again shortly.",
        errorCode: "safety_check_unavailable",
    });
}

/**
 * Retries once, then refuses: a caller can try again later, but an image made
 * without its check can't be taken back. Returns undefined when Azure rejects
 * the input itself; its error code doesn't say why.
 */
async function analyzeContent(
    path: string,
    body: object,
): Promise<ContentSafetyResults | undefined> {
    const apiKey = getImageEnv("AZURE_MYCELI_PROD_API_KEY");
    for (let attempt = 0; apiKey && attempt < 2; attempt++) {
        try {
            const response = await fetch(
                `${CONTENT_SAFETY_ENDPOINT}${path}?api-version=2023-10-01`,
                {
                    method: "POST",
                    headers: {
                        "Ocp-Apim-Subscription-Key": apiKey,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(body),
                },
            );

            if (response.ok) {
                const verdict = readVerdict(await response.json());
                if (verdict) return verdict;
                console.error("Azure Content Safety returned no verdict");
                continue;
            }

            await response.body?.cancel();
            console.error(
                "Azure Content Safety analysis error:",
                response.status,
            );
            if (response.status === 400 || response.status === 413)
                return undefined;
        } catch {
            console.error("Azure Content Safety analysis failed");
        }
    }
    throw safetyCheckUnavailable();
}

export async function analyzeTextSafety(
    text: string,
): Promise<ContentSafetyResults> {
    // Azure rejects blank text, and there is nothing to check in it.
    if (!text.trim()) return SAFE_RESULT;

    const characters = Array.from(text);
    const parts: string[] = [];
    let start = 0;
    do {
        parts.push(characters.slice(start, start + MAX_TEXT_LENGTH).join(""));
        start += MAX_TEXT_LENGTH - TEXT_OVERLAP;
    } while (start + TEXT_OVERLAP < characters.length);

    const results = await Promise.all(
        parts.map(async (part) => {
            if (!part.trim()) return SAFE_RESULT;
            const result = await analyzeContent("/contentsafety/text:analyze", {
                text: part,
            });
            if (!result) throw safetyCheckUnavailable();
            return result;
        }),
    );
    return results.find(({ safe }) => !safe) ?? SAFE_RESULT;
}

function analyzeImage(image: Buffer) {
    return analyzeContent("/contentsafety/image:analyze", {
        image: { content: image.toString("base64") },
    });
}

export async function analyzeImageSafety(
    image: Buffer,
): Promise<ContentSafetyResults> {
    const result = await analyzeImage(image);
    if (result) return result;

    // Azure takes images of 50 to 7,200 pixels a side and up to 4 MB. Check a
    // copy that fits; the provider still gets the original.
    const copy = await transformImage(image, {
        format: "image/jpeg",
        width: 1536,
        height: 1536,
        fit: "pad",
    }).catch((error) => {
        if (!UNREADABLE_IMAGE_CODES.includes(error.cause?.code))
            throw safetyCheckUnavailable();
        throw new UserImageError(
            "Input image could not be read. Use a valid JPEG, PNG or WebP image.",
            "unsupported_image_media_type",
        );
    });
    const copyResult = await analyzeImage(copy);
    if (!copyResult) throw safetyCheckUnavailable();
    return copyResult;
}

export async function requireSafePrompt(prompt: string): Promise<void> {
    const promptSafetyResult = await analyzeTextSafety(prompt);
    if (!promptSafetyResult.safe) {
        logError("Azure Content Safety rejected prompt");
        throw UpstreamError.fromProvider(400, {
            message: `Prompt contains unsafe content: ${promptSafetyResult.formattedViolations}`,
        });
    }
}
