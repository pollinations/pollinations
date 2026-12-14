import { inputIdKey } from "@shared/stored-input.ts";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";

/**
 * Streams a multipart request into Media, which stores each uploaded file
 * for the request's duration like a large chat input. The route then reads a
 * form whose files are their media URLs, so no file is held in this Worker.
 */
export function ingestMultipartInputs(limits: {
    fileFields: string[];
    maxFiles: number;
    maxFileSize: number;
}) {
    return createMiddleware<Env>(async (c, next) => {
        const contentType = c.req.header("content-type") ?? "";
        if (!contentType.includes("multipart/form-data")) return next();
        const result = await c.env.MEDIA.ingestMultipart(
            c.req.raw.body,
            contentType,
            inputIdKey(
                c.env.BETTER_AUTH_SECRET,
                c.var.auth.requireUser().id,
                c.var.auth.apiKey?.byopClientKeyId ?? null,
            ),
            limits,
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

export type StoredInput = { sha256: string; contentType: string };
