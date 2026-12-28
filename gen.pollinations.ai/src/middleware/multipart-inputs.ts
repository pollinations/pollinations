import { signInApp } from "@shared/auth/api-key-metadata.ts";
import { UpstreamError } from "@shared/error.ts";
import { inputIdKey } from "@shared/stored-input.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";

// JSON bodies up to this size, such as URL-only edits, are parsed as before.
const INLINE_JSON_LIMIT = 1024 * 1024;

const idKey = (c: Context<Env>) =>
    inputIdKey(
        c.env.BETTER_AUTH_SECRET,
        c.var.auth.requireUser().id,
        signInApp(c.var.auth.apiKey) ?? null,
    );

/**
 * Streams a request's uploaded files into Media, which stores each one for
 * the request's duration like a large chat input: multipart files, and
 * base64 data URLs in the `jsonFields` of a large JSON body. The route then
 * reads a form or JSON whose files are their media URLs, so no file is held
 * in this Worker.
 */
export function ingestInputs(limits: {
    fileFields: string[];
    jsonFields: string[];
    maxFiles: number;
    maxFileSize: number;
}) {
    const { jsonFields, ...multipartLimits } = limits;
    return createMiddleware<Env>(async (c, next) => {
        const contentType = c.req.header("content-type") ?? "";
        if (!contentType.includes("multipart/form-data")) {
            // As for large chat bodies, a body without a length (chunked)
            // is parsed as before.
            if (!(Number(c.req.header("content-length")) > INLINE_JSON_LIMIT))
                return next();
            const result = await c.env.MEDIA.ingestJson(
                c.req.raw.body,
                idKey(c),
                c.var.auth.requireUser().id,
                {
                    keys: jsonFields,
                    maxFiles: limits.maxFiles,
                    maxFileSize: limits.maxFileSize,
                },
            );
            let json: string;
            if ("error" in result) {
                // A body of the model alone lets tracking start, keeping the
                // requested model for the refusal's attribution; the route
                // then raises the refusal.
                c.set("inputError", result.error);
                json = JSON.stringify({ model: result.error.model });
            } else {
                json = result.json;
                c.set(
                    "storedInputs",
                    new Map(
                        result.inputs.map(({ url, ...input }) => [url, input]),
                    ),
                );
            }
            const headers = new Headers(c.req.raw.headers);
            headers.set("content-length", String(Buffer.byteLength(json)));
            c.req.raw = new Request(c.req.raw, { body: json, headers });
            return next();
        }
        const result = await c.env.MEDIA.ingestMultipart(
            c.req.raw.body,
            contentType,
            idKey(c),
            c.var.auth.requireUser().id,
            multipartLimits,
        );
        // The route raises it after tracking starts, so the refusal is
        // recorded like any other invalid request.
        if ("error" in result) {
            c.set("inputError", result.error);
            // Keeps the requested model for the refusal's attribution.
            const form = new FormData();
            if (result.error.model) form.set("model", result.error.model);
            c.set("formData", form);
            return next();
        }
        const form = new FormData();
        const storedInputs = new Map<string, StoredInput>();
        for (const part of result.parts) {
            if (part.kind === "field") {
                form.append(part.name, part.value);
                continue;
            }
            form.append(part.field, part.url);
            storedInputs.set(part.url, {
                sha256: part.sha256,
                contentType: part.contentType,
            });
        }
        c.set("formData", form);
        c.set("storedInputs", storedInputs);
        await next();
    });
}

export type StoredInput = {
    sha256: string;
    contentType: string;
    byteLength?: number;
};

/** Raises Media's refusal of the request's inputs, if it refused them. */
export const raiseInputError = createMiddleware<Env>(async (c, next) => {
    const error = c.var.inputError;
    if (error)
        throw new UpstreamError(error.status, { message: error.message });
    await next();
});
