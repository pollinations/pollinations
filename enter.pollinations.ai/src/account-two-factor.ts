import {
    APIError,
    createAuthMiddleware,
    freshSessionMiddleware,
    getAuthoritativeSessionFromCtx,
} from "better-auth/api";
import { twoFactor } from "better-auth/plugins";

// Better Auth's own sign-in lockout defaults.
const MAX_FAILED_CODES = 10;
const LOCK_MS = 15 * 60 * 1000;

export function accountTwoFactor(baseURL: string) {
    const plugin = twoFactor({
        issuer: "Pollinations.ai",
        allowPasswordless: true,
    });
    const signIn = plugin.hooks.after[0];

    return {
        ...plugin,
        hooks: {
            before: [
                {
                    matcher: (ctx: { path?: string }) =>
                        ctx.path?.startsWith("/two-factor/") === true,
                    handler: createAuthMiddleware(async (ctx) => {
                        if (ctx.body?.trustDevice) {
                            throw new APIError("BAD_REQUEST", {
                                message: "Verify your code at each sign-in.",
                            });
                        }
                        if (ctx.path === "/two-factor/enable") {
                            await freshSessionMiddleware(ctx);
                            return;
                        }
                        if (ctx.path !== "/two-factor/disable") return;
                        // Social accounts have no Pollinations password. Verify the current
                        // factor in this authenticated request before accepting its removal.
                        const session =
                            await getAuthoritativeSessionFromCtx(ctx);
                        if (!session) throw new APIError("UNAUTHORIZED");
                        const code = ctx.headers?.get(
                            "X-Pollinations-Factor-Code",
                        );
                        if (!code)
                            throw new APIError("BAD_REQUEST", {
                                message:
                                    "Enter an authenticator or recovery code.",
                            });
                        const verify =
                            ctx.headers?.get("X-Pollinations-Factor-Method") ===
                            "backup"
                                ? plugin.endpoints.verifyBackupCode
                                : plugin.endpoints.verifyTOTP;
                        // Better Auth counts failed codes only during sign-in, so
                        // count them here on the same row and lock at the same
                        // limit: a stolen session must not get unlimited guesses.
                        const where = [
                            { field: "userId", value: session.user.id },
                        ];
                        const factor = await ctx.context.adapter.findOne<{
                            lockedUntil?: Date | null;
                        }>({ model: "twoFactor", where });
                        if (factor?.lockedUntil) {
                            const now = new Date();
                            if (new Date(factor.lockedUntil) > now)
                                throw new APIError("TOO_MANY_REQUESTS", {
                                    code: "ACCOUNT_TEMPORARILY_LOCKED",
                                    message:
                                        "Too many attempts. Wait a few minutes before trying again.",
                                });
                            // Only the first request after expiry resets the counter.
                            await ctx.context.adapter.updateMany({
                                model: "twoFactor",
                                where: [
                                    ...where,
                                    {
                                        field: "lockedUntil",
                                        operator: "lte",
                                        value: now,
                                    },
                                ],
                                update: {
                                    lockedUntil: null,
                                    failedVerificationCount: 0,
                                },
                            });
                        }
                        try {
                            await verify({
                                context: ctx.context,
                                headers: ctx.headers,
                                body: { code },
                            });
                        } catch (error) {
                            const failed =
                                await ctx.context.adapter.incrementOne<{
                                    failedVerificationCount?: number;
                                }>({
                                    model: "twoFactor",
                                    where,
                                    increment: { failedVerificationCount: 1 },
                                });
                            if (
                                (failed?.failedVerificationCount ?? 0) >=
                                MAX_FAILED_CODES
                            )
                                await ctx.context.adapter.update({
                                    model: "twoFactor",
                                    where,
                                    update: {
                                        lockedUntil: new Date(
                                            Date.now() + LOCK_MS,
                                        ),
                                    },
                                });
                            throw error;
                        }
                    }),
                },
            ],
            after: [
                {
                    ...signIn,
                    // The built-in matcher covers password sign-ins. Its handler also
                    // handles our OAuth sessions, including Google's ID-token flow.
                    matcher: (ctx: Parameters<typeof signIn.matcher>[0]) =>
                        signIn.matcher(ctx) ||
                        ctx.path === "/callback/:id" ||
                        ctx.path === "/sign-in/social",
                },
                {
                    matcher: (ctx: Parameters<typeof signIn.matcher>[0]) =>
                        ctx.path === "/callback/:id" &&
                        typeof ctx.context.returned === "object" &&
                        ctx.context.returned !== null &&
                        "twoFactorRedirect" in ctx.context.returned &&
                        ctx.context.returned.twoFactorRedirect === true,
                    handler: createAuthMiddleware(async (ctx) => {
                        const next = new URL(
                            ctx.context.responseHeaders?.get("location") ??
                                "/account",
                            baseURL,
                        );
                        const challenge = new URL("/two-factor", baseURL);
                        if (next.origin === challenge.origin)
                            challenge.searchParams.set(
                                "returnTo",
                                next.pathname + next.search + next.hash,
                            );
                        throw ctx.redirect(challenge.toString());
                    }),
                },
            ],
        },
    };
}
