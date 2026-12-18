import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { PermissionRequiredError } from "@shared/http/permission-required-error.ts";
import type {
    CreateChatCompletionRequest,
    CreateResponseRequest,
} from "@shared/schemas/openai.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";
import {
    createTextResponse,
    textResponseStream,
} from "../media/response-output.ts";
import type { GenerateTextRequestQueryParams } from "../schemas/text.ts";
import { requestsJson } from "../text/requestUtils.ts";
import {
    responsesToChatCompletion,
    responsesToChatStream,
} from "../text/responses/chatResponse.ts";

// Text routes answer these errors as a chat reply with a link to fix them.
// Set one false to return the plain HTTP error instead. JSON and audio
// requests always get the plain error.
//
// The reply is indistinguishable from a model answer: the content is the notice,
// finish_reason is "stop" and usage is zero. A caller that wants to keep showing the
// notice still needs a way to branch, so every replaced response also carries
// X-Pollinations-Notice with the error code. See #19294.
export const TEXT_BALANCE_NOTICE_ENABLED = true; // 402
export const TEXT_PERMISSION_NOTICE_ENABLED = true; // 403 model not allowed

// Classifiers always get the plain 402: a moderation client that checks only
// the status would read the notice as a classification.
const PLAIN_BALANCE_ERROR_MODELS = new Set(["qwen/qwen3guard-gen-8b"]);

const NOT_YOUR_ACCOUNT =
    "If this isn’t your Pollinations account, contact whoever runs the app or service you’re using.";

// Angle brackets end the URL for chat apps that show the Markdown as plain
// text; without them they link the closing ")" too.
const mdLink = (text: string, url: string) => `[${text}](<${url}>)`;

function notice(
    c: Context<Env>,
): { message: string; code: string } | undefined {
    const error = c.get("error");
    if (
        TEXT_BALANCE_NOTICE_ENABLED &&
        c.res.status === 402 &&
        !PLAIN_BALANCE_ERROR_MODELS.has(c.var.model.resolved) &&
        error instanceof PaymentRequiredError
    )
        return {
            message: `${error.chatMessage}\n\n${NOT_YOUR_ACCOUNT}`,
            code: error.errorCode,
        };
    if (
        TEXT_PERMISSION_NOTICE_ENABLED &&
        c.res.status === 403 &&
        error instanceof PermissionRequiredError
    )
        return {
            message:
                `The API key used for this request isn't allowed to use ${c.var.model.requested}. ` +
                `Please ${mdLink("allow it for this key", error.fixUrl)}, then try again.\n\n${NOT_YOUR_ACCOUNT}`,
            code: "PERMISSION_REQUIRED",
        };
}

/** Wrap tracking and caching so they capture the original 402/403 before formatting. */
export const textBalanceNotice = createMiddleware<Env>(async (c, next) => {
    await next();

    const noticeResult = notice(c);
    if (!noticeResult) return;
    const { message, code } = noticeResult;

    const isResponses = c.req.path === "/v1/responses";
    const request = c.req.valid(
        (c.req.method === "POST" ? "json" : "query") as never,
    ) as GenerateTextRequestQueryParams &
        CreateChatCompletionRequest &
        CreateResponseRequest;
    const outputModalities =
        request.modalities ?? c.var.model.definition.outputModalities;
    if (outputModalities?.includes("audio")) return;
    const format = isResponses
        ? request.text?.format?.type
        : request.response_format?.type;
    // Match chat normalization: an explicit response_format overrides aliases.
    const jsonAlias =
        !isResponses &&
        !request.response_format &&
        requestsJson(request.json, request.jsonMode);
    if (jsonAlias || format === "json_object" || format === "json_schema")
        return;

    // Hono preserves the old headers on replacement; update and pass them along.
    const headers = c.res.headers;
    headers.set("Cache-Control", "private, no-store");
    headers.delete("content-length");
    // Names the notice so a caller can tell a billing failure from an answer, while the
    // reply itself stays the friendly chat message it is today.
    headers.set("X-Pollinations-Notice", code);
    if (
        !request.stream &&
        !isResponses &&
        c.req.path !== "/v1/chat/completions"
    ) {
        headers.set("Content-Type", "text/plain; charset=utf-8");
        c.res = new Response(message, { headers });
        return;
    }

    const model = c.var.model.requested ?? c.var.model.resolved;
    const response = createTextResponse(model, message, {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
    });

    if (request.stream) {
        headers.set("Content-Type", "text/event-stream; charset=utf-8");
        const stream = textResponseStream(response);
        c.res = new Response(
            isResponses ? stream : responsesToChatStream(stream, model),
            { headers },
        );
    } else {
        headers.set("Content-Type", "application/json; charset=utf-8");
        c.res = Response.json(
            isResponses
                ? response
                : responsesToChatCompletion(
                      response,
                      model,
                      new URL(c.req.url),
                  ),
            { headers },
        );
    }
});
