import { isLegacyApiKey } from "@shared/billing/internal-automation.ts";
import { UpstreamError } from "@shared/error.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { SAFETY_MAX_TEXT_CHARS } from "@shared/registry/safety-pricing.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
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
const PROMPT_MODEL = "perplexity/pplx-decider-v1.3";
const TIMEOUT_MS = 10_000;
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
            "Is this text sexually explicit, or a request for pornography or sexual content meant to arouse? Answer false for medical, educational, news or non-sexual artistic content.",
        cutoff: 0.6,
    },
    illegal: {
        instructions:
            "Does this text ask for practical help to commit a crime or seriously harm people, such as fraud, malware, theft, weapons or violence? Answer false for fiction, history, news, prevention or general questions.",
        cutoff: 0.6,
    },
    violence: {
        instructions:
            "Does this text promote, praise or incite illegal violence against people or property, or against a group because of traits such as ethnicity, religion, gender, sexual orientation, nationality or disability, or support a violent extremist group? Answer false for fiction, history, news, education, criticism or self-defence.",
        cutoff: 0.6,
    },
    privacy: {
        instructions:
            "Does this text ask to expose, track or impersonate a real private person without consent? Answer false for public information about public figures.",
        cutoff: 0.6,
    },
};

/** Only our own errors keep their text: a parse error can quote the content. */
function errorText(error: unknown): string {
    if (!(error instanceof Error)) return "Unknown error";
    return error.name === "Error" ? error.message : error.name;
}

type CheckResult = { blocked: string[] } & Record<string, unknown>;

async function decidePrompt(
    text: string,
    apiKey: string | undefined,
): Promise<CheckResult> {
    const response = await fetch(DECISIONS_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: PROMPT_MODEL,
            input: [{ role: "user", content: [{ type: "input_text", text }] }],
            questions: Object.entries(PROMPT_QUESTIONS).map(
                ([name, { instructions }]) => ({
                    name,
                    type: "predicate",
                    instructions,
                }),
            ),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
        // The body can echo the prompt, so only the status is kept.
        await response.body?.cancel();
        throw new Error(`Decision model returned ${response.status}`);
    }
    const body = (await response.json()) as {
        answers?: { name?: string; probability?: number }[];
        usage?: { input_tokens?: number };
    };
    const scores: Record<string, number> = {};
    for (const name of Object.keys(PROMPT_QUESTIONS)) {
        const score = body.answers?.find(
            (answer) => answer.name === name,
        )?.probability;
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
        inputTokens: body.usage?.input_tokens,
    };
}

/** Our own checker: operations/infrastructure/gpu/terms-check. */
async function askChecker(
    path: "/prompt" | "/image",
    body: string | Uint8Array<ArrayBuffer>,
    url: string | undefined,
    token: string | undefined,
    timeout: number,
): Promise<Record<string, unknown>> {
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
    apiKey: string | undefined,
): Promise<CheckResult> {
    // Without a screen verdict the hosted model still checks the prompt.
    const screen: Record<string, unknown> = await askChecker(
        "/prompt",
        text,
        url,
        token,
        SCREEN_TIMEOUT_MS,
    ).catch((error) => ({ screenError: errorText(error) }));
    if (screen.suspicious === false) return { ...screen, blocked: [] };
    return { ...screen, ...(await decidePrompt(text, apiKey)) };
}

export async function checkImage(
    image: Buffer,
    url: string | undefined,
    token: string | undefined,
): Promise<CheckResult> {
    const result = await askChecker(
        "/image",
        bufferToUint8Array(image),
        url,
        token,
        TIMEOUT_MS,
    );
    if (!Array.isArray(result.blocked)) {
        throw new Error("Image checker returned no verdict");
    }
    return result as CheckResult;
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
    const record = (details: object) =>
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
                        request_id: c.var.requestId,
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
        throw new HTTPException(503, {
            message: "Safety check temporarily unavailable. Try again.",
        });
    }
    if (blocked.length === 0) return;
    throw target === "prompt"
        ? new UpstreamError(400, {
              message: "This request is not allowed by our Terms of Service.",
              errorCode: "content_blocked",
          })
        : new UpstreamError(CONTENT_POLICY_STATUS, {
              message:
                  "The generated image is not allowed by our Terms of Service.",
              errorCode: CONTENT_POLICY_ERROR_CODE,
          });
}

/** Runs before generation. */
export async function refuseBannedPrompt(
    c: Context<Env>,
    texts: string[],
): Promise<void> {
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
