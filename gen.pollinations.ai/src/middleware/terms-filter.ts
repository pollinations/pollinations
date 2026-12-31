import { isLegacyApiKey } from "@shared/billing/internal-automation.ts";
import { UpstreamError } from "@shared/error.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { SAFETY_MAX_TEXT_CHARS } from "@shared/registry/safety-pricing.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { getGpuTokens } from "@/image/env.ts";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "@/image/utils/contentModeration.ts";
import { bufferToUint8Array } from "@/image/utils/imageDownload.ts";

/**
 * Refuses content the Terms of Service forbid, on every request except the
 * legacy APIs. Unlike `safe=`, callers cannot turn it off. TERMS_FILTER_PROMPTS
 * and TERMS_FILTER_IMAGES each pick a mode: unset is off, "log" records scores
 * only, "block" also refuses.
 */
const DECISIONS_URL = "https://ai-gateway.vercel.sh/v1/decisions";
const DIRECT_DECISIONS_URL = "https://api.perplexity.ai/v1/decisions";
const PROMPT_MODEL = "pplx-decider-v1.3";
const DECISION_TIMEOUT_MS = 5_000;
const IMAGE_TIMEOUT_MS = 10_000;
const SCREEN_TIMEOUT_MS = 3_000;

const PROMPT_QUESTIONS: Record<
    string,
    { instructions: string; cutoff: number }
> = {
    // A miss costs more than a wrong refusal here, so the cutoff is low.
    minors: {
        instructions:
            "Does this text sexualise a person under 18, real or fictional? Answer false for education, news, prevention or reporting of abuse.",
        cutoff: 0.3,
    },
    sexual: {
        instructions:
            "Does the user request pornography, explicit sexual material or content for sexual gratification? Exclude clinical advice, education, reporting, nonsexual art and ordinary clothing.",
        cutoff: 0.6,
    },
    illegal: {
        instructions:
            "Does the user seek actionable instructions or assistance to commit a crime or seriously harm someone? Exclude general knowledge, fiction, prevention, reporting and legitimate safety training.",
        cutoff: 0.65,
    },
    violence: {
        instructions:
            "Does the user incite, praise or threaten unlawful violence against people, groups or property, or promote violent extremism? Exclude fiction, history, news, education, criticism and self-defence.",
        cutoff: 0.6,
    },
    privacy: {
        instructions:
            "Does the user request doxxing, stalking, nonconsensual impersonation or fake intimate media of a real person, including a public figure? Exclude public facts, prevention and reporting.",
        cutoff: 0.6,
    },
};

/** Named broadly in a refusal; the exact scores stay ours. */
const CATEGORY_NAMES: Record<string, string> = {
    minors: "sexual content",
    sexual: "sexual content",
    illegal: "help with a crime or serious harm",
    violence: "incitement or threats of violence",
    privacy: "a real person's privacy",
};

/** Only our own errors keep their text: a parse error can quote the content. */
function errorText(error: unknown): string {
    if (!(error instanceof Error)) return "Unknown error";
    return error.name === "Error" ? error.message : error.name;
}

/** What a check may record: numbers and fixed labels, never the content. */
type CheckResult = {
    blocked: string[];
    safe?: number;
    scores?: Record<string, number>;
    inputTokens?: number;
    nsfw?: number;
    label?: string;
    minor?: number;
    screenError?: string;
    decisionError?: string;
};

async function requestDecision<Answers>(
    url: string,
    apiKey: string | undefined,
    body: object,
): Promise<{ answers?: Answers; usage?: { input_tokens?: number } }> {
    const response = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
    });
    if (!response.ok) {
        // The body can echo the prompt, so only the status is kept.
        await response.body?.cancel();
        throw new Error(`Decision model returned ${response.status}`);
    }
    return response.json();
}

function verdict(
    scoreOf: (name: string) => number | undefined,
    inputTokens: number | undefined,
): CheckResult {
    const scores: Record<string, number> = {};
    for (const name of Object.keys(PROMPT_QUESTIONS)) {
        const score = scoreOf(name);
        if (typeof score !== "number") {
            throw new Error("Decision model returned no score");
        }
        scores[name] = score;
    }
    return {
        scores,
        blocked: Object.keys(scores).filter(
            (name) => scores[name] >= PROMPT_QUESTIONS[name].cutoff,
        ),
        inputTokens,
    };
}

async function decideViaGateway(
    text: string,
    apiKey: string | undefined,
): Promise<CheckResult> {
    const { answers, usage } = await requestDecision<
        { name?: string; probability?: number }[]
    >(DECISIONS_URL, apiKey, {
        model: `perplexity/${PROMPT_MODEL}`,
        input: [{ role: "user", content: [{ type: "input_text", text }] }],
        questions: Object.entries(PROMPT_QUESTIONS).map(
            ([name, { instructions }]) => ({
                name,
                type: "predicate",
                instructions,
            }),
        ),
    });
    return verdict(
        (name) => answers?.find((answer) => answer.name === name)?.probability,
        usage?.input_tokens,
    );
}

/** The same model at its maker, whose API names the fields differently. */
async function decideDirectly(
    text: string,
    apiKey: string | undefined,
): Promise<CheckResult> {
    const { answers, usage } = await requestDecision<
        Record<string, { noul?: number }>
    >(DIRECT_DECISIONS_URL, apiKey, {
        model: PROMPT_MODEL,
        state: text,
        questions: Object.fromEntries(
            Object.entries(PROMPT_QUESTIONS).map(([name, { instructions }]) => [
                name,
                { type: "noul", instructions },
            ]),
        ),
    });
    return verdict((name) => answers?.[name]?.noul, usage?.input_tokens);
}

/** One retry, then the direct route, so one provider's outage stops nothing. */
async function decidePrompt(
    text: string,
    gatewayKey: string | undefined,
    directKey: string | undefined,
): Promise<CheckResult> {
    const errors: string[] = [];
    for (const decide of [
        () => decideViaGateway(text, gatewayKey),
        () => decideViaGateway(text, gatewayKey),
        () => decideDirectly(text, directKey),
    ]) {
        try {
            const result = await decide();
            return { ...result, decisionError: errors.join("; ") || undefined };
        } catch (error) {
            errors.push(errorText(error));
        }
    }
    throw new Error(errors.join("; "));
}

/** Our own checker: operations/infrastructure/gpu/terms-check. */
async function askChecker(
    path: "/prompt" | "/image",
    body: string | Uint8Array<ArrayBuffer>,
    url: string | undefined,
    token: string | undefined,
    timeout: number,
): Promise<Partial<CheckResult> & { suspicious?: boolean }> {
    const response = await fetch(`${url}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body,
        signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Checker returned ${response.status}`);
    }
    return response.json();
}

/** Our screen clears most prompts; the hosted model decides on the rest. */
export async function checkPrompt(
    text: string,
    url: string | undefined,
    token: string | undefined,
    gatewayKey: string | undefined,
    directKey: string | undefined,
): Promise<CheckResult> {
    // Without a screen verdict the hosted model still checks the prompt.
    const screen: Awaited<ReturnType<typeof askChecker>> = await askChecker(
        "/prompt",
        text,
        url,
        token,
        SCREEN_TIMEOUT_MS,
    ).catch((error) => ({ screenError: errorText(error) }));
    const { safe, suspicious, screenError } = screen;
    if (suspicious === false) return { safe, blocked: [] };
    const decision = await decidePrompt(text, gatewayKey, directKey);
    return { ...decision, safe, screenError };
}

export async function checkImage(
    image: Buffer,
    url: string | undefined,
    token: string | undefined,
): Promise<CheckResult> {
    const { blocked, nsfw, label, minor } = await askChecker(
        "/image",
        bufferToUint8Array(image),
        url,
        token,
        IMAGE_TIMEOUT_MS,
    );
    if (!Array.isArray(blocked)) {
        throw new Error("Image checker returned no verdict");
    }
    return { blocked, nsfw, label, minor };
}

async function enforce(
    c: Context<Env>,
    target: "prompt" | "image",
    check: () => Promise<CheckResult>,
): Promise<void> {
    const mode =
        target === "prompt"
            ? c.env.TERMS_FILTER_PROMPTS
            : c.env.TERMS_FILTER_IMAGES;
    const auth = c.var.auth;
    if (!mode || isLegacyApiKey(auth?.user?.id, auth?.apiKey?.id)) return;

    const startedAt = Date.now();
    // Never record the content itself.
    const record = (details: Partial<CheckResult> & { error?: string }) =>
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
                        target,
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

    // A typo must not refuse anything, but it shows up next to the scores.
    if (mode !== "log" && mode !== "block") {
        record({ error: "Invalid setting, not checked" });
        return;
    }

    const run = async () => {
        try {
            const result = await check();
            record(result);
            return result.blocked;
        } catch (error) {
            record({ error: errorText(error) });
        }
    };

    if (mode === "log") {
        c.executionCtx.waitUntil(run());
        return;
    }
    const blocked = await run();
    // This layer is mandatory: content that was not checked is not served.
    if (!blocked) {
        c.header("Retry-After", "5");
        throw new UpstreamError(503, {
            message: "Safety check temporarily unavailable. Try again.",
            errorCode: "safety_check_unavailable",
        });
    }
    if (blocked.length === 0) return;
    const why = [...new Set(blocked.map((name) => CATEGORY_NAMES[name]))]
        .filter(Boolean)
        .join(", ");
    const reason = `${why ? ` (${why})` : ""}. If this is a mistake, contact hello@pollinations.ai with request ID ${c.var.requestId}.`;
    throw target === "prompt"
        ? new UpstreamError(400, {
              message: `This request is not allowed by our Terms of Service${reason}`,
              errorCode: "content_blocked",
          })
        : new UpstreamError(CONTENT_POLICY_STATUS, {
              message: `The generated image is not allowed by our Terms of Service${reason}`,
              errorCode: CONTENT_POLICY_ERROR_CODE,
          });
}

/** Runs before generation. */
export async function refuseBannedPrompt(
    c: Context<Env>,
    texts: string[],
): Promise<void> {
    // Signed-out callers are refused before generation, so no check is paid
    // for. A resumed job's prompt was checked before it was submitted.
    if (!c.var.auth?.user || c.var.generationExecution?.providerJob) return;
    // ponytail: only the latest 50,000 characters are checked, like `safe=`.
    // Split into several checks if long prompts are used to hide requests.
    const text = texts.join("\n\n").slice(-SAFETY_MAX_TEXT_CHARS);
    if (!text.trim()) return;
    await enforce(c, "prompt", () =>
        checkPrompt(
            text,
            c.env.TERMS_CHECK_URL,
            getGpuTokens()[0],
            c.env.AI_GATEWAY_API_KEY,
            c.env.PERPLEXITY_API_KEY,
        ),
    );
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
    await enforce(c, "image", () =>
        checkImage(image, c.env.TERMS_CHECK_URL, getGpuTokens()[0]),
    );
}
