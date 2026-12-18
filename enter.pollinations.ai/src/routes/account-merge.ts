import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { Env } from "../env.ts";
import { accountRateLimit, auth } from "../middleware/auth.ts";
import {
    createMergeTicket,
    executeMerge,
    MERGE_FRESH_MS,
    MERGE_TICKET_COOKIE,
    planMerge,
    readMergeTicket,
} from "../services/account-merge.ts";
import {
    captureProductEvent,
    visitorCountry,
} from "../utils/product-analytics.ts";

const ticketCookie = {
    path: "/api/account-merge",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: MERGE_FRESH_MS / 1000,
} as const;

/**
 * Merging two accounts needs a recent sign-in to each: the first starts a
 * ticket in this browser, the second sign-in finishes it. Session cookie
 * only: an API key can never merge accounts.
 */
export const accountMergeRoutes = new Hono<Env>()
    .use(auth({ allowSessionCookie: true, allowApiKey: false }))
    .use(accountRateLimit)
    .use("*", async (c, next) => {
        await next();
        c.header("Cache-Control", "private, no-store, max-age=0");
    })
    .get("/", async (c) => {
        const user = c.var.auth.requireUser();
        const fresh = isFresh(c.var.auth.session?.createdAt);
        const startedBy = await readMergeTicket(
            c.env.DB,
            getCookie(c, MERGE_TICKET_COOKIE),
        );
        const plan =
            fresh && startedBy && startedBy !== user.id
                ? await planMerge(c.env.DB, startedBy, user.id)
                : null;
        return c.json({
            fresh,
            started: startedBy === user.id,
            plan,
        });
    })
    .post("/start", async (c) => {
        const user = c.var.auth.requireUser();
        if (!isFresh(c.var.auth.session?.createdAt))
            throw new HTTPException(403, {
                message: "Sign in again to start the merge.",
            });
        const ticket = await createMergeTicket(c.env.DB, user.id);
        setCookie(c, MERGE_TICKET_COOKIE, ticket, ticketCookie);
        return c.json({ started: true });
    })
    .post("/confirm", async (c) => {
        const user = c.var.auth.requireUser();
        const session = c.var.auth.session;
        const startedBy = await readMergeTicket(
            c.env.DB,
            getCookie(c, MERGE_TICKET_COOKIE),
        );
        if (!session || !isFresh(session.createdAt) || !startedBy)
            throw new HTTPException(403, {
                message: "The merge expired. Please start again.",
            });
        const plan = await planMerge(c.env.DB, startedBy, user.id);
        if (!plan)
            throw new HTTPException(400, {
                message: "Sign in to your other account to merge.",
            });
        if (plan.blockers.length)
            throw new HTTPException(409, { message: plan.blockers[0] });
        if (!(await executeMerge(c.env.DB, plan, session.id)))
            throw new HTTPException(409, {
                message: "These accounts were already merged.",
            });
        deleteCookie(c, MERGE_TICKET_COOKIE, ticketCookie);
        c.var.log.info(
            "ACCOUNT_MERGED: survivor={survivor} absorbed={absorbed}",
            { survivor: plan.survivor.id, absorbed: plan.absorbed.id },
        );
        c.executionCtx.waitUntil(
            captureProductEvent(c.env, "account_merged", plan.survivor.id, {
                ...visitorCountry(c.req.raw.headers),
            }),
        );
        return c.json({ survivorId: plan.survivor.id });
    })
    .delete("/", (c) => {
        deleteCookie(c, MERGE_TICKET_COOKIE, ticketCookie);
        return c.json({ cancelled: true });
    });

function isFresh(createdAt: Date | string | undefined) {
    return (
        createdAt !== undefined &&
        Date.now() - new Date(createdAt).getTime() < MERGE_FRESH_MS
    );
}
