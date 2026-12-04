import { createOTP } from "@better-auth/utils/otp";
import type { GenericEndpointContext } from "better-auth";
import {
    APIError,
    createAuthMiddleware,
    freshSessionMiddleware,
    getAuthoritativeSessionFromCtx,
} from "better-auth/api";
import { constantTimeEqual, symmetricDecrypt } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins";

// Better Auth's own sign-in lockout defaults.
const MAX_FAILED_CODES = 10;
const LOCK_MS = 15 * 60 * 1000;

// Better Auth verifies the code and manages sessions, challenge attempts and lockouts.
// Only forward a code it can accept after atomically claiming its step for this factor.
async function claimTotp(
    db: D1Database,
    ctx: GenericEndpointContext,
    userId: string | undefined,
    code: unknown,
) {
    if (!userId || typeof code !== "string" || !/^\d{6}$/.test(code)) return "";
    const factor = await db
        .prepare(
            "SELECT id, secret FROM two_factor WHERE user_id = ? AND (locked_until IS NULL OR locked_until <= unixepoch())",
        )
        .bind(userId)
        .first<{ id: string; secret: string }>();
    if (!factor) return "";

    const secret = await symmetricDecrypt({
        key: ctx.context.secretConfig,
        data: factor.secret,
    });
    const otp = createOTP(secret);
    const current = Math.floor(Date.now() / 30_000);
    let matched = -1;
    for (const step of [current - 1, current, current + 1]) {
        if (constantTimeEqual(code, await otp.hotp(step))) matched = step;
    }
    if (matched < 0) return "";
    const result = await db
        .prepare(
            "UPDATE two_factor SET last_totp_step = ? WHERE id = ? AND last_totp_step < ?",
        )
        .bind(matched, factor.id, matched)
        .run();
    return result.meta.changes === 1 ? code : "";
}

export function accountTwoFactor(baseURL: string, db: D1Database) {
    const plugin = twoFactor({
        issuer: "Pollinations",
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
                        if (ctx.path === "/two-factor/verify-totp") {
                            const session =
                                await getAuthoritativeSessionFromCtx(ctx);
                            let userId = session?.user.id;
                            if (!userId) {
                                const cookie =
                                    ctx.context.createAuthCookie("two_factor");
                                const challenge = await ctx.getSignedCookie(
                                    cookie.name,
                                    ctx.context.secret,
                                );
                                const pending =
                                    challenge &&
                                    (await ctx.context.internalAdapter.findVerificationValue(
                                        challenge,
                                    ));
                                if (pending && pending.expiresAt > new Date())
                                    userId = pending.value;
                            }
                            const code = await claimTotp(
                                db,
                                ctx,
                                userId,
                                ctx.body?.code,
                            );
                            return { context: { body: { ...ctx.body, code } } };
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
                        const recovery =
                            ctx.headers?.get("X-Pollinations-Factor-Method") ===
                            "backup";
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
                        const verify = recovery
                            ? plugin.endpoints.verifyBackupCode
                            : plugin.endpoints.verifyTOTP;
                        const verificationCode = recovery
                            ? code
                            : await claimTotp(db, ctx, session.user.id, code);
                        try {
                            await verify({
                                context: ctx.context,
                                headers: ctx.headers,
                                body: { code: verificationCode },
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
                        return;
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
