import { Buffer } from "node:buffer";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import { PAID_REQUEST_HOLD } from "@shared/billing/text-limits.ts";
import {
    getPriceDefinitionForModel,
    type ModelDefinition,
    type UsageType,
} from "@shared/registry/registry.ts";
import type { Context } from "hono";
import type { Env } from "../env.ts";
import { type FallbackCandidate, fallbackCandidates } from "../fallback.ts";

type TextInput = Record<string, unknown>;

// Byte-level tokenizers can represent an ordinary text byte with one token.
// These allowances cover provider-added instructions and role delimiters for
// admission estimates. The actual usage receipt remains authoritative.
const REQUEST_FRAMING = 4096;
const MESSAGE_FRAMING = 64;

function structuredFormat(format: unknown) {
    return (
        format != null &&
        !(
            typeof format === "object" &&
            "type" in format &&
            format.type === "text"
        )
    );
}

function plainInputTokens(body: TextInput): number | undefined {
    if (
        (Array.isArray(body.tools) ? body.tools.length : body.tools) ||
        (Array.isArray(body.functions)
            ? body.functions.length
            : body.functions) ||
        body.previous_response_id ||
        body.conversation ||
        structuredFormat(body.response_format) ||
        (body.text != null &&
            (typeof body.text !== "object" ||
                ("format" in body.text &&
                    structuredFormat(body.text.format)))) ||
        body.web_search_options
    )
        return undefined;
    let bytes = REQUEST_FRAMING;
    for (const field of [body.instructions, body.system]) {
        if (field == null) continue;
        if (typeof field !== "string") return undefined;
        bytes += MESSAGE_FRAMING + Buffer.byteLength(field);
    }
    const input = body.messages ?? body.input ?? body.prompt;
    if (typeof input === "string")
        return bytes + MESSAGE_FRAMING + Buffer.byteLength(input);
    if (!Array.isArray(input)) return undefined;
    for (const message of input) {
        if (
            !message ||
            typeof message !== "object" ||
            Object.keys(message).some(
                (key) => !["role", "content", "name", "type"].includes(key),
            )
        )
            return undefined;
        bytes += MESSAGE_FRAMING;
        if (typeof message.content === "string") {
            bytes += Buffer.byteLength(message.content);
        } else if (Array.isArray(message.content)) {
            for (const part of message.content) {
                if (
                    !part ||
                    !["text", "input_text", "output_text"].includes(
                        part.type,
                    ) ||
                    typeof part.text !== "string"
                )
                    return undefined;
                bytes += MESSAGE_FRAMING + Buffer.byteLength(part.text);
            }
        } else return undefined;
        if (typeof message.name === "string")
            bytes += Buffer.byteLength(message.name);
    }
    return bytes;
}

function positiveCount(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
}

function textHold(
    definition: ModelDefinition,
    body: TextInput,
    plainTokens: number | undefined,
): number | undefined {
    if (definition.category !== "text" && definition.category !== "decision")
        return undefined;
    // Quote all listed token usage even if the receipt adds fees whose amount
    // is unknown before generation. The hold never caps the final charge.
    const context = positiveCount(definition.contextLength);
    if (context === undefined) return undefined;
    const input = Math.min(context, plainTokens ?? context);
    const outputParams = [
        "max_completion_tokens",
        "max_tokens",
        "max_output_tokens",
    ];
    const supportsCap = definition.supportedParameters?.some((p) =>
        outputParams.includes(p),
    );
    // If the caller supplied both aliases, quote the larger cap.
    const explicit = supportsCap
        ? Math.max(0, ...outputParams.map((k) => positiveCount(body[k]) ?? 0))
        : 0;
    const output = Math.min(
        context,
        positiveCount(definition.maxCompletionTokens) ?? context,
        explicit || context,
    );
    const choices = Math.max(
        positiveCount(body.n) ?? 1,
        positiveCount(body.best_of) ?? 1,
    );
    let amount = 0;
    for (const variant of [
        undefined,
        ...Object.keys(definition.costVariants ?? {}),
    ]) {
        const sheet = getPriceDefinitionForModel(definition, variant);
        let inputRate = 0;
        let outputRate = 0;
        for (const [unit, rate] of Object.entries(sheet)) {
            if (!rate) continue;
            const billedUnit = definition.priceUnits?.[unit as UsageType]?.unit;
            if (
                !unit.endsWith("Tokens") ||
                (billedUnit && billedUnit !== "token") ||
                !Number.isFinite(rate)
            )
                continue;
            if (unit.startsWith("prompt"))
                inputRate = Math.max(inputRate, rate);
            else outputRate = Math.max(outputRate, rate);
        }
        amount = Math.max(
            amount,
            input * inputRate + output * choices * outputRate,
        );
    }
    return amount;
}

// Flat per-generation prices and character/byte-priced TTS have request-side
// units. Token-metered speech and reference-media duration need a receipt.
function fixedMediaHold(definition: ModelDefinition, body: TextInput) {
    if (
        definition.billing ||
        !["audio", "3d", "image"].includes(definition.category)
    )
        return undefined;
    let amount = 0;
    for (const variant of [
        undefined,
        ...Object.keys(definition.costVariants ?? {}),
    ]) {
        const sheet = getPriceDefinitionForModel(definition, variant);
        let price = 0;
        for (const [unit, rate] of Object.entries(sheet)) {
            if (!rate) continue;
            if (
                definition.flatRate &&
                !definition.priceUnits?.[unit as UsageType] &&
                (unit === "completionImageTokens" ||
                    unit === "completionAudioTokens")
            ) {
                price += rate;
            } else if (
                definition.category === "audio" &&
                unit === "completionAudioTokens" &&
                typeof body.input === "string"
            ) {
                const billedUnit =
                    definition.priceUnits?.completionAudioTokens?.unit;
                if (billedUnit === "token") return undefined;
                price +=
                    rate *
                    (billedUnit === "byte"
                        ? Buffer.byteLength(body.input)
                        : body.input.length);
            } else if (
                unit === "promptAudioSeconds" &&
                sheet.completionAudioSeconds &&
                typeof body.input === "string" &&
                !body.reference_audio &&
                !body.reference_video &&
                !body.conditioning_ref &&
                !body.composition_plan
            ) {
            } else if (
                definition.category === "audio" &&
                unit === "completionAudioSeconds"
            ) {
                if (
                    body.composition_plan ||
                    body.reference_audio ||
                    body.reference_video
                )
                    return undefined;
                const seconds = Number(
                    body.duration ??
                        body.seconds ??
                        definition.defaultDuration ??
                        definition.maxDuration,
                );
                if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
                price +=
                    rate * Math.max(seconds, definition.minBilledSeconds ?? 0);
            } else return undefined;
        }
        amount = Math.max(amount, price);
    }
    return amount;
}

async function quoteInput(
    c: Context<Env>,
    speech: boolean,
): Promise<TextInput> {
    const json = c.req.valid("json" as never) as TextInput | undefined;
    if (json) return json;
    const query = c.req.valid("query" as never) as TextInput | undefined;
    const params = c.req.valid("param" as never) as TextInput | undefined;
    if (params?.prompt !== undefined || params?.text !== undefined)
        return { ...query, prompt: params.prompt, input: params.text };
    if (speech) {
        // POST speech parses JSON itself, after admission. Read Hono's cached
        // body so execution can parse the same input. No audio/file uploads.
        const fields = c.var.formData;
        if (fields)
            return Object.fromEntries(
                [
                    "input",
                    "duration",
                    "seconds",
                    "composition_plan",
                    "reference_audio",
                    "reference_video",
                ].map((key) => [key, fields.get(key)]),
            );
        if (
            c.req.method === "POST" &&
            c.req.header("content-type")?.includes("application/json")
        ) {
            return (await c.req.json().catch(() => undefined)) ?? {};
        }
    }
    return query ?? {};
}

/** Local Paid admission estimate in Pollen. Never contacts the provider. */
export async function getPaidRequestHoldQuote(
    c: Context<Env>,
    candidate?: FallbackCandidate,
): Promise<number> {
    const routes = candidate ? [candidate] : fallbackCandidates(c.var.model);
    const speech =
        c.var.model?.endpoint?.startsWith("/v1/audio/speech") ||
        c.req.path === "/v1/audio/speech" ||
        c.req.path === "/v1/audio/speech/with-timestamps";
    const body = await quoteInput(c, Boolean(speech));
    const plainTokens = plainInputTokens(body);
    let baseline = 0;
    for (const route of routes) {
        const definition = route.definition;
        if (!definition) continue;
        const price =
            c.var.balance?.requestPrice?.({ resolved: route.id, definition }) ??
            textHold(definition, body, plainTokens) ??
            fixedMediaHold(definition, body);
        if (typeof price === "number" && Number.isFinite(price))
            baseline = Math.max(baseline, price);
    }
    const retail = withByopMarkup(
        baseline,
        Boolean(c.var.auth?.apiKey?.byopMarkupApplies),
    );
    return paidHoldForCost(retail);
}

/** A whole-cent Paid hold for a bounded retail price; unknown uses the floor. */
export function paidHoldForCost(retail: number): number {
    if (!Number.isFinite(retail)) return PAID_REQUEST_HOLD;
    // Round to ledger precision before rounding the hold up to a whole cent.
    const unitsPerPollen = 10 ** POLLEN_BILLING_PRECISION;
    const cents = Math.ceil(
        Math.round(retail * unitsPerPollen) / (unitsPerPollen / 100),
    );
    return Math.max(PAID_REQUEST_HOLD, cents / 100);
}
