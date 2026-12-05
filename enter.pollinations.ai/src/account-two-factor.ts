import { defineRequestState } from "@better-auth/core/context";
import { createOTP } from "@better-auth/utils/otp";
import type { GenericEndpointContext } from "better-auth";
import {
    APIError,
    createAuthMiddleware,
    freshSessionMiddleware,
    getAuthoritativeSessionFromCtx,
    isAPIError,
} from "better-auth/api";
import { constantTimeEqual, symmetricDecrypt } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins";

// Better Auth's own sign-in lockout defaults.
const MAX_FAILED_CODES = 10;
const LOCK_MS = 15 * 60 * 1000;

type TotpStep = { userId: string; factorId: string; step: number };
// Shared only by the verifier and the session-create hook of this request.
const signInStep = defineRequestState<TotpStep | null>(() => null);

async function unusedTotpStep(
    db: D1Database,
    ctx: GenericEndpointContext,
    userId: string,
    code: unknown,
    verified: boolean,
): Promise<TotpStep | null> {
    if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
    const factor = await db
        .prepare(
            "SELECT id, secret, last_totp_step FROM two_factor WHERE user_id = ? AND verified = ? AND (locked_until IS NULL OR locked_until <= unixepoch())",
        )
        .bind(userId, Number(verified))
        .first<{ id: string; secret: string; last_totp_step: number }>();
    if (!factor) return null;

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
    return matched > factor.last_totp_step
        ? { userId, factorId: factor.id, step: matched }
        : null;
}

async function claimStep(db: D1Database, candidate: TotpStep | null) {
    if (!candidate) return false;
    const { factorId, step } = candidate;
    const result = await db
        .prepare(
            "UPDATE two_factor SET last_totp_step = ? WHERE id = ? AND last_totp_step < ?",
        )
        .bind(step, factorId, step)
        .run();
    return result.meta.changes === 1;
}

// At this point Better Auth has accepted and consumed the challenge, but has not
// issued a session. Enrollment rotates an existing session and claims separately.
export async function claimSignInTotp(
    db: D1Database,
    userId: string,
    ctx: GenericEndpointContext | null,
) {
    if (ctx?.path !== "/two-factor/verify-totp" || ctx.context.session) return;
    const candidate = await signInStep.get();
    if (candidate?.userId !== userId || !(await claimStep(db, candidate))) {
        throw new APIError("UNAUTHORIZED", {
            code: "INVALID_TWO_FACTOR_COOKIE",
            message: "Start sign-in again and enter a new authenticator code.",
        });
    }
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
                        if (
                            ctx.path === "/two-factor/verify-totp" ||
                            ctx.path === "/two-factor/verify-backup-code"
                        ) {
                            const session =
                                await getAuthoritativeSessionFromCtx(ctx);
                            const backup =
                                ctx.path === "/two-factor/verify-backup-code";
                            if (
                                session &&
                                (session.user.twoFactorEnabled || backup)
                            )
                                throw new APIError("FORBIDDEN", {
                                    message:
                                        "Verification requires a pending sign-in or authenticator setup.",
                                });
                            if (backup) return; // Better Auth requires a pending challenge.
                            let userId = session?.user.id;
                            if (!userId) {
                                const cookie =
                                    ctx.context.createAuthCookie("two_factor");
                                const identifier = await ctx.getSignedCookie(
                                    cookie.name,
                                    ctx.context.secret,
                                );
                                const challenge =
                                    identifier &&
                                    (await ctx.context.internalAdapter.findVerificationValue(
                                        identifier,
                                    ));
                                if (
                                    challenge &&
                                    challenge.expiresAt > new Date()
                                )
                                    userId = challenge.value;
                            }
                            const candidate = userId
                                ? await unusedTotpStep(
                                      db,
                                      ctx,
                                      userId,
                                      ctx.body?.code,
                                      !session,
                                  )
                                : null;
                            // Send replays through Better Auth's wrong-code path so they count as failures.
                            // During sign-in only reserve the step once the challenge itself succeeds.
                            const usable = session
                                ? await claimStep(db, candidate)
                                : Boolean(candidate);
                            if (!session) await signInStep.set(candidate);
                            return {
                                context: {
                                    body: {
                                        ...ctx.body,
                                        code: usable ? ctx.body.code : "",
                                    },
                                },
                            };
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
                        const usable =
                            recovery ||
                            (await claimStep(
                                db,
                                await unusedTotpStep(
                                    db,
                                    ctx,
                                    session.user.id,
                                    code,
                                    true,
                                ),
                            ));
                        try {
                            await verify({
                                context: ctx.context,
                                headers: ctx.headers,
                                body: { code: usable ? code : "" },
                            });
                        } catch (error) {
                            if (
                                !isAPIError(error) ||
                                (error.body?.code !== "INVALID_CODE" &&
                                    error.body?.code !== "INVALID_BACKUP_CODE")
                            )
                                throw error;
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
