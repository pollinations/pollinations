import { createPollinationsAuth } from "@pollinations/auth/server";
import { Hono } from "hono";
import type { Env } from "./env.ts";
import { kpiRoutes } from "./kpi.ts";

export function normalizeRequestPath(rawPathname: string): string | null {
    let decoded = rawPathname;
    for (let pass = 0; pass < 3; pass++) {
        let next: string;
        try {
            next = decodeURIComponent(decoded);
        } catch {
            return null;
        }
        if (next === decoded) break;
        decoded = next;
    }
    if (decoded.includes("\0")) return null;
    const collapsed = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    try {
        return new URL(collapsed, "https://normalize.invalid").pathname.replace(
            /\/{2,}/g,
            "/",
        );
    } catch {
        return null;
    }
}

function hasProtectedPrefix(normalizedLower: string, prefix: string): boolean {
    return (
        normalizedLower === prefix || normalizedLower.startsWith(`${prefix}/`)
    );
}

const app = new Hono<Env>()
    .use("*", async (c, next) => {
        const normalized = normalizeRequestPath(c.req.path);
        if (normalized === null) {
            return c.json({ error: "Invalid request path" }, 400);
        }
        const lower = normalized.toLowerCase();
        if (
            !hasProtectedPrefix(lower, "/api") &&
            !hasProtectedPrefix(lower, "/auth")
        ) {
            return c.env.ASSETS.fetch(c.req.raw);
        }
        c.header("Cache-Control", "private, no-store");
        if (!c.env.POLLINATIONS_AUTH_SESSION_SECRET) {
            return c.json(
                { error: "App session signing is not configured" },
                503,
            );
        }
        const auth = createPollinationsAuth({
            clientId: c.env.POLLINATIONS_OAUTH_CLIENT_ID,
            sessionSecret: c.env.POLLINATIONS_AUTH_SESSION_SECRET,
            baseUrl: c.env.POLLINATIONS_AUTH_BASE_URL,
        });
        const response = await auth.handle(c.req.raw);
        if (response) return response;
        if (
            !(await auth.getUser(c.req.raw, (value) =>
                c.header("Set-Cookie", value, { append: true }),
            ))
        ) {
            return c.json({ error: "Sign in to this app to continue" }, 401);
        }
        await next();
    })
    .route("/api/kpi", kpiRoutes);

export default app;
