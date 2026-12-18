import { createHmac } from "node:crypto";
import { UpstreamError } from "@shared/error.ts";
import type {
    CreateChatCompletionRequest,
    MessageContentPart,
} from "@shared/schemas/openai.ts";
import type { SafeValue } from "@shared/schemas/safety.ts";
import {
    invalidSafeTokens,
    normalizeSafeValue,
    parseSafeFeatures,
    SAFETY_HEADER_NAME,
    VALID_SAFE_TOKENS,
} from "@shared/schemas/safety.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import type { Env } from "@/env.ts";
import {
    applyGuardrail,
    type BedrockGuardrailEnv,
    type BedrockResponse,
    checkShield,
    isSensitiveOnly,
    resolveBedrockCredentials,
    resolveBedrockGuardrailEnv,
} from "@/utils/bedrock-guardrail.ts";
import { classifyTriggers } from "@/utils/safety-features.ts";
import { scanSensitiveMessages } from "../utils/bedrock-sensitive-cache.ts";
import { getRequiredSafetyFeatures } from "./model.ts";

type SafetyContext = Context<Env>;
type ChatBody = CreateChatCompletionRequest & Record<string, unknown>;
type ChatMessage = ChatBody["messages"][number];
const SAFETY_HEADERS_KEY = "safetyHeaders";
const SAFETY_MAX_TEXT_CHARS = 50_000;
const SAFETY_MAX_TEXT_PARTS = 25;

export type SafetyVariables = {
    safetyHeaders?: Record<string, string>;
};

type SafetyInput = string | string[] | ChatBody;

type PreparedSafetyInput = {
    texts: string[];
    safe?: SafeValue;
    rebuild: (safeTexts: string[]) => SafetyInput;
};

export function applySafetyToInput(
    c: SafetyContext,
    input: string,
    safe?: SafeValue,
): Promise<string>;
export function applySafetyToInput(
    c: SafetyContext,
    input: string[],
    safe?: SafeValue,
): Promise<string[]>;
export function applySafetyToInput(
    c: SafetyContext,
    input: ChatBody,
): Promise<ChatBody>;
export async function applySafetyToInput(
    c: SafetyContext,
    input: SafetyInput,
    safe?: SafeValue,
): Promise<SafetyInput> {
    const prepared = prepareSafetyInput(input, safe);
    const safeTexts = await checkSafetyTexts(c, prepared.texts, prepared.safe);
    return prepared.rebuild(safeTexts);
}

async function checkSafetyTexts(
    c: SafetyContext,
    texts: string[],
    bodySafe?: SafeValue,
): Promise<string[]> {
    const safeValue = resolveSafeValue(c, bodySafe);
    const requestedFeatures = getRequestFeatures(safeValue);
    const requiredFeatures = getRequiredSafetyFeatures(c.var.model);
    const features = new Set([...requestedFeatures, ...requiredFeatures]);
    if (features.size === 0) return texts;

    const guardrailInputs = selectGuardrailInputs(texts);
    if (guardrailInputs.length === 0) return texts;
    const scannedTexts = guardrailInputs.map((input) => input.text);
    const scannedCharacters = scannedTexts.reduce(
        (length, text) => length + text.length,
        0,
    );
    const inlineEnabled = c.env.BEDROCK_SHIELD_INLINE === "on";
    const inlineShield = inlineEnabled && features.has("shield");
    const legacyFeatures = new Set(features);
    if (inlineShield) legacyFeatures.delete("shield");
    const separateSensitiveFeatures = new Set<"privacy" | "secrets">();
    // A legacy content block can replace redaction output and mark PII as blocked.
    if (
        inlineEnabled &&
        features.has("privacy") &&
        (features.has("sexual") || features.has("violence"))
    ) {
        for (const feature of ["privacy", "secrets"] as const) {
            if (legacyFeatures.delete(feature))
                separateSensitiveFeatures.add(feature);
        }
    }
    const guardrailEnv = legacyFeatures.size
        ? resolveBedrockGuardrailEnv(c.env, legacyFeatures)
        : undefined;
    const redactionEnv = separateSensitiveFeatures.size
        ? resolveBedrockGuardrailEnv(c.env, separateSensitiveFeatures)
        : undefined;
    const shieldCredentials = inlineShield
        ? resolveBedrockCredentials(c.env)
        : undefined;

    setSafetyHeader(c, "X-Safety-Applied", [...features].join(","));
    if (
        (legacyFeatures.size && !guardrailEnv) ||
        (separateSensitiveFeatures.size && !redactionEnv) ||
        (inlineShield && !shieldCredentials)
    ) {
        setSafetyHeader(c, "X-Safety-Status", "misconfigured");
        throw new HTTPException(503, {
            message: "Safety service not configured",
        });
    }

    let response: BedrockResponse | undefined;
    let shield: Awaited<ReturnType<typeof checkShield>> | undefined;
    let redaction: BedrockResponse | undefined;
    let cacheReusedParts: number | undefined;
    const userId = c.var.auth?.user?.id;
    let bedrockCalls = 0;
    let bedrockInputParts = 0;
    let bedrockInputCharacters = 0;
    function recordBedrockInput(input: string[]) {
        bedrockCalls++;
        bedrockInputParts += input.length;
        bedrockInputCharacters += input.reduce(
            (total, text) => total + text.length,
            0,
        );
    }
    function scanBedrock(input: string[], config: BedrockGuardrailEnv) {
        recordBedrockInput(input);
        return applyGuardrail(input, "INPUT", config);
    }
    const scanStartedAt = Date.now();
    try {
        if (
            c.env.BEDROCK_SENSITIVE_MESSAGE_CACHE === "on" &&
            features.size === 2 &&
            isSensitiveOnly(features) &&
            guardrailEnv &&
            userId &&
            c.env.BETTER_AUTH_SECRET
        ) {
            const result = await scanSensitiveMessages({
                texts,
                parts: guardrailInputs,
                guardrail: guardrailEnv,
                secret: c.env.BETTER_AUTH_SECRET,
                account: userId,
                model: c.var.model?.resolved,
                requestUrl: c.req.url,
                scan: (input) => scanBedrock(input, guardrailEnv),
                cacheWrite: (write) => c.executionCtx.waitUntil(write),
            });
            response = result.response;
            cacheReusedParts = result.reusedParts;
        } else {
            if (shieldCredentials) recordBedrockInput(scannedTexts);
            [response, redaction, shield] = await Promise.all([
                guardrailEnv
                    ? scanBedrock(scannedTexts, guardrailEnv)
                    : undefined,
                redactionEnv
                    ? scanBedrock(scannedTexts, redactionEnv)
                    : undefined,
                shieldCredentials
                    ? checkShield(scannedTexts, shieldCredentials)
                    : undefined,
            ]);
        }
    } catch (error) {
        if (error instanceof HTTPException) throw error;
        c.get("log").error("Bedrock guardrail failed: {error}", {
            error: String(error),
        });
        setSafetyHeader(c, "X-Safety-Status", "unavailable");
        throw new HTTPException(503, {
            message: "Safety service temporarily unavailable",
        });
    }

    const legacyTriggers = classifyTriggers(response ?? {}, legacyFeatures);
    const sensitiveTriggers = redaction
        ? classifyTriggers(redaction, separateSensitiveFeatures)
        : undefined;
    const blockedFeatures = legacyTriggers.blockedFeatures;
    for (const feature of sensitiveTriggers?.blockedFeatures ?? []) {
        blockedFeatures.add(feature);
    }
    if (shield?.blocked) blockedFeatures.add("shield");
    const redactedIds =
        sensitiveTriggers?.redactedIds ?? legacyTriggers.redactedIds;
    const inputFingerprint =
        userId && c.env.BETTER_AUTH_SECRET
            ? createHmac("sha256", c.env.BETTER_AUTH_SECRET)
                  .update(
                      inlineShield || redactionEnv
                          ? "guardrail-input:inline-shield-v2\0"
                          : "guardrail-input:v1\0",
                  )
                  .update(
                      JSON.stringify([
                          c.env.ENVIRONMENT,
                          userId,
                          guardrailEnv?.region ?? shieldCredentials?.region,
                          guardrailEnv?.guardrailIdentifier,
                          guardrailEnv?.guardrailVersion,
                          [...features].sort(),
                          scannedTexts,
                          ...(redactionEnv
                              ? [
                                    redactionEnv.guardrailIdentifier,
                                    redactionEnv.guardrailVersion,
                                ]
                              : []),
                      ]),
                  )
                  .digest("hex")
            : undefined;

    // The request logger's context can contain prompts from the request URL.
    console.info({
        message: "Bedrock guardrail usage",
        environment: c.env.ENVIRONMENT,
        route: routePath(c),
        model: c.var.model?.resolved,
        requestId: c.var.requestId,
        inputFingerprint,
        scanStartedAt,
        requestedFeatures: [...requestedFeatures],
        requiredFeatures,
        scannedCharacters,
        scannedParts: guardrailInputs.length,
        bedrockCalls,
        bedrockInputParts,
        bedrockInputCharacters,
        ...(cacheReusedParts !== undefined && { cacheReusedParts }),
        guardrailAction:
            shield?.blocked || redaction?.action === "GUARDRAIL_INTERVENED"
                ? "GUARDRAIL_INTERVENED"
                : (response?.action ?? "NONE"),
        blockedFeatures: [...blockedFeatures],
        contentPolicyUnits: response?.usage?.contentPolicyUnits,
        sensitiveInformationPolicyUnits: redaction
            ? (response?.usage?.sensitiveInformationPolicyUnits ?? 0) +
              (redaction.usage?.sensitiveInformationPolicyUnits ?? 0)
            : response?.usage?.sensitiveInformationPolicyUnits,
        ...(shield && {
            promptAttackPolicyUnits: shield.promptAttackPolicyUnits,
            inlineContentPolicyUnits: shield.inlineContentPolicyUnits,
        }),
    });

    if (!shield && !redaction && response?.action !== "GUARDRAIL_INTERVENED")
        return texts;

    if (blockedFeatures.size > 0) {
        throw new UpstreamError(400, {
            message: `Request blocked by safety filter: ${[...blockedFeatures].join(", ")}`,
            errorCode: "content_blocked",
        });
    }

    const redactedResponse = redaction ?? response;
    if (
        !features.has("privacy") ||
        redactedResponse?.action !== "GUARDRAIL_INTERVENED"
    )
        return texts;

    const safeTexts = [...texts];
    let changed = false;
    for (const [outputIndex, input] of guardrailInputs.entries()) {
        const redacted = redactedResponse.outputs?.[outputIndex]?.text;
        if (!redacted || redacted === input.text) continue;
        safeTexts[input.originalIndex] =
            texts[input.originalIndex].slice(0, input.offset) + redacted;
        changed = true;
    }

    if (changed) {
        if (redactedIds.length > 0) {
            setSafetyHeader(c, "X-Safety-Redacted", redactedIds.join(","));
        }
        return safeTexts;
    }

    return texts;
}

function selectGuardrailInputs(texts: string[]) {
    const inputs: { originalIndex: number; text: string; offset: number }[] =
        [];
    let remainingChars = SAFETY_MAX_TEXT_CHARS;
    let remainingParts = SAFETY_MAX_TEXT_PARTS;

    // For large requests, scan the latest text window and leave earlier
    // context unchanged.
    for (
        let index = texts.length - 1;
        index >= 0 && remainingChars > 0 && remainingParts > 0;
        index--
    ) {
        const text = texts[index];
        if (!text.trim()) continue;

        const scannedText =
            text.length > remainingChars ? text.slice(-remainingChars) : text;
        inputs.push({
            originalIndex: index,
            text: scannedText,
            offset: text.length - scannedText.length,
        });
        remainingChars -= scannedText.length;
        remainingParts--;
    }

    return inputs.reverse();
}

function resolveSafeValue(
    c: SafetyContext,
    providedSafe?: SafeValue,
): SafeValue {
    if (providedSafe !== undefined && providedSafe !== null) {
        return providedSafe;
    }
    return c.req.query("safe") ?? c.req.header(SAFETY_HEADER_NAME);
}

export function withSafetyHeaders(
    c: SafetyContext,
    response: Response,
): Response {
    const safetyHeaders = c.get(SAFETY_HEADERS_KEY);
    if (!safetyHeaders) return response;

    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(safetyHeaders)) {
        headers.set(name, value);
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

function setSafetyHeader(c: SafetyContext, name: string, value: string): void {
    c.header(name, value);
    const current = c.get(SAFETY_HEADERS_KEY) ?? {};
    current[name] = value;
    c.set(SAFETY_HEADERS_KEY, current);
}

function prepareSafetyInput(
    input: SafetyInput,
    safe?: SafeValue,
): PreparedSafetyInput {
    if (typeof input === "string") {
        return {
            texts: [input],
            safe,
            rebuild: ([safeText]) => safeText,
        };
    }
    if (Array.isArray(input)) {
        return { texts: input, safe, rebuild: (safeTexts) => safeTexts };
    }

    const targets = collectChatTextTargets(input);
    return {
        texts: targets.map((target) => target.text),
        safe: input.safe as SafeValue,
        rebuild: (safeTexts) => rebuildChatInput(input, targets, safeTexts),
    };
}

function rebuildChatInput(
    body: ChatBody,
    targets: ChatTextTarget[],
    safeTexts: string[],
): ChatBody {
    let nextMessages = body.messages;
    let nextSystem = body.system;
    let changed = false;
    for (const [targetIndex, target] of targets.entries()) {
        const safeText = safeTexts[targetIndex];
        if (safeText === target.text) continue;
        changed = true;

        if (target.kind === "system") {
            nextSystem = safeText;
            continue;
        }

        if (nextMessages === body.messages) nextMessages = [...body.messages];
        const message = {
            ...nextMessages[target.messageIndex],
        } as ChatMessage;

        if (target.field === "refusal" && target.partIndex === undefined) {
            (message as Record<string, unknown>).refusal = safeText;
        } else if (target.partIndex === undefined) {
            message.content = safeText;
        } else if (Array.isArray(message.content)) {
            const content = [...message.content] as MessageContentPart[];
            content[target.partIndex] = {
                ...content[target.partIndex],
                [target.field]: safeText,
            } as MessageContentPart;
            message.content = content;
        }

        nextMessages[target.messageIndex] = message;
    }

    if (!changed) return body;
    return {
        ...body,
        messages: nextMessages,
        ...(nextSystem !== undefined ? { system: nextSystem } : {}),
    };
}

type ChatTextTarget =
    | { kind: "system"; text: string }
    | {
          kind: "message";
          messageIndex: number;
          partIndex?: number;
          field: "content" | "text" | "refusal";
          text: string;
      };

function collectChatTextTargets(body: ChatBody): ChatTextTarget[] {
    const targets: ChatTextTarget[] = [];
    if (typeof body.system === "string") {
        targets.push({ kind: "system", text: body.system });
    }

    for (const [messageIndex, message] of body.messages.entries()) {
        const refusal = (message as Record<string, unknown>).refusal;
        if (typeof refusal === "string") {
            targets.push({
                kind: "message",
                messageIndex,
                field: "refusal",
                text: refusal,
            });
        }

        const content = message.content;
        if (typeof content === "string") {
            targets.push({
                kind: "message",
                messageIndex,
                field: "content",
                text: content,
            });
            continue;
        }
        if (!Array.isArray(content)) continue;

        for (const [partIndex, part] of content.entries()) {
            const partText = extractPartTextTarget(part);
            if (partText) {
                targets.push({
                    kind: "message",
                    messageIndex,
                    partIndex,
                    field: partText.field,
                    text: partText.text,
                });
            }
            // Non-text parts, like image_url/video_url, are not sent to
            // text-only Bedrock guardrails and remain unchanged.
        }
    }

    return targets;
}

function extractPartTextTarget(
    part: MessageContentPart,
): { field: "text" | "refusal"; text: string } | null {
    const record = part as Record<string, unknown>;
    if (
        (part.type === "text" ||
            part.type === "input_text" ||
            part.type === "output_text") &&
        typeof record.text === "string"
    ) {
        return { field: "text", text: record.text };
    }
    if (part.type === "refusal" && typeof record.refusal === "string") {
        return { field: "refusal", text: record.refusal };
    }
    return null;
}

function getRequestFeatures(safeValue: SafeValue) {
    const normalized = normalizeSafeValue(safeValue);
    const invalid = invalidSafeTokens(normalized);
    if (invalid.length > 0) {
        throw new HTTPException(400, {
            message: `Unknown safe feature: ${invalid.join(", ")}. Valid: ${[...VALID_SAFE_TOKENS].join(", ")}`,
        });
    }

    return parseSafeFeatures(normalized);
}
