import { getUserBalance } from "@shared/billing/balance.ts";
import { getPaidWalletAvailability } from "@shared/billing/paid-holds.ts";
import { validator } from "@shared/middleware/validator.ts";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../env.ts";
import { auth } from "../middleware/auth.ts";

export const walletOverflowRoutes = new Hono<Env>()
    .use(async (c, next) => {
        if (!["local", "development", "test"].includes(c.env.ENVIRONMENT))
            return c.notFound();
        c.header("Cache-Control", "private, no-store");
        return next();
    })
    .use(auth({ allowSessionCookie: true, allowApiKey: false }))
    .use(async (c, next) => {
        c.var.auth.requireUser();
        if (
            c.req.method === "PATCH" &&
            c.req.header("origin") !== new URL(c.env.BETTER_AUTH_URL).origin
        )
            return c.json({ error: "A same-origin request is required." }, 403);
        return next();
    })
    .get("/", async (c) => {
        const db = drizzle(c.env.DB);
        const userId = c.var.auth.requireUser().id;
        const [wallet, paid] = await Promise.all([
            getUserBalance(db, userId),
            getPaidWalletAvailability(db, userId),
        ]);
        return c.json({
            enabled: wallet.allowPaidOverflow ?? false,
            questSpentToday: wallet.questSpentToday ?? 0,
            paid,
        });
    })
    .patch(
        "/",
        validator("json", z.strictObject({ enabled: z.boolean() })),
        async (c) => {
            const { enabled } = c.req.valid("json");
            await c.env.DB.prepare(
                "UPDATE user SET allow_paid_overflow = ? WHERE id = ?",
            )
                .bind(enabled ? 1 : 0, c.var.auth.requireUser().id)
                .run();
            return c.json({ enabled });
        },
    );
