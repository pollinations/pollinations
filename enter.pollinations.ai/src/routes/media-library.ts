import {
    decodeCursor,
    MEDIA_LIBRARY_PAGE_SIZE,
    MEDIA_TYPES,
    mediaLibraryRateLimited,
} from "@shared/media-library.ts";
import { validator } from "@shared/middleware/validator.ts";
import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../env.ts";
import { accountRateLimit, auth } from "../middleware/auth.ts";

const querySchema = z.object({
    limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(MEDIA_LIBRARY_PAGE_SIZE)
        .default(20),
    cursor: z.string().min(1).max(1024).optional(),
    q: z.string().trim().min(1).max(100).optional(),
    source: z.enum(["uploaded", "generated"]).optional(),
    type: z.enum(MEDIA_TYPES).optional(),
});

export const mediaLibraryRoutes = new Hono<Env>()
    .use(auth({ allowSessionCookie: true, allowApiKey: false }))
    .use(accountRateLimit)
    .use("*", async (c, next) => {
        c.header("Cache-Control", "private, no-store");
        c.var.auth.requireUser();
        await next();
    })
    .get("/", validator("query", querySchema), async (c) => {
        const options = c.req.valid("query");
        if (options.cursor) {
            try {
                decodeCursor(options.cursor);
            } catch {
                return c.json({ error: "Invalid cursor" }, 400);
            }
        }
        const page = await c.env.MEDIA_LIBRARY.listLibrary(
            c.var.auth.requireUser().id,
            null,
            options,
        );
        if (page === 429) return mediaLibraryRateLimited(c);
        if (c.env.ENVIRONMENT === "local") {
            for (const item of page.items) {
                item.url = `http://localhost:8790/${encodeURIComponent(item.id)}`;
            }
        }
        return c.json(page);
    })
    .delete(
        "/:id",
        validator("json", z.object({ storedAt: z.iso.datetime() })),
        async (c) => {
            const result = await c.env.MEDIA_LIBRARY.deleteUpload(
                c.var.auth.requireUser().id,
                c.req.param("id"),
                c.req.valid("json").storedAt,
            );
            if ("error" in result)
                return c.json({ error: result.error }, result.status);
            return c.json(result);
        },
    )
    .post("/:id/remove", async (c) => {
        const result = await c.env.MEDIA_LIBRARY.removeFromLibrary(
            c.var.auth.requireUser().id,
            c.req.param("id"),
        );
        if (result === 429) return mediaLibraryRateLimited(c);
        if (!result)
            return c.json(
                { error: "This file is no longer in your library." },
                404,
            );
        return c.json(result);
    })
    .post(
        "/:id/extend",
        validator("json", z.object({ storedAt: z.iso.datetime() })),
        async (c) => {
            const result = await c.env.MEDIA_LIBRARY.extendLibrary(
                c.var.auth.requireUser().id,
                null,
                c.req.param("id"),
                c.req.valid("json").storedAt,
            );
            if (result === 429) return mediaLibraryRateLimited(c);
            if (!result)
                return c.json(
                    {
                        error: "This file is no longer available in your library.",
                    },
                    404,
                );
            return c.json(result);
        },
    );
