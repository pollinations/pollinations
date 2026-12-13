import { inputIdKey } from "@shared/stored-input.ts";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Env } from "../env.ts";

/**
 * Streams a multipart request into Media, which stores each uploaded file in
 * the caller's library like a large chat input. The route then reads a form
 * whose files are their media URLs, so no file is held in this Worker.
 */
export function ingestMultipartInputs(limits: {
    fileFields: string[];
    maxFiles: number;
    maxFileSize: number;
}) {
    return createMiddleware<Env>(async (c, next) => {
        const contentType = c.req.header("content-type") ?? "";
        if (!contentType.includes("multipart/form-data")) return next();
        const user = c.var.auth.requireUser();
        const appKeyId = c.var.auth.apiKey?.byopClientKeyId ?? null;
        const result = await c.env.MEDIA.ingestMultipart(
            c.req.raw.body,
            contentType,
            {
                userId: user.id,
                appKeyId,
                idKey: await inputIdKey(
                    c.env.BETTER_AUTH_SECRET,
                    user.id,
                    appKeyId,
                ),
            },
            limits,
        );
        if ("error" in result)
            throw new HTTPException(result.error.status, {
                message: result.error.message,
            });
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
