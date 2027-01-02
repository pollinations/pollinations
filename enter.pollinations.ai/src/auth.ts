import { createHmac } from "node:crypto";
import { oauthProvider } from "@better-auth/oauth-provider";
import {
    authAdditionalFields,
    INVITE_REF_COOKIE,
} from "@shared/auth/additional-fields.ts";
import {
    assertStagingAccess,
    createApiKeyPlugin,
    StagingAccessDeniedError,
} from "@shared/auth/api-key.ts";
import { ACCOUNT_RESTRICTED_MESSAGE, isUserBanned } from "@shared/auth/ban.ts";
import * as betterAuthSchema from "@shared/db/better-auth.ts";
import {
    account as accountTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import {
    getInstallationToken,
    githubAppCredentialsFromEnv,
} from "@shared/github/app-auth.ts";
import {
    AUTH_TRUSTED_ORIGINS,
    isIsolatedStaging,
    STAGING_WORKERS,
} from "@shared/public-urls.ts";
import {
    type BetterAuthOptions,
    type BetterAuthPlugin,
    betterAuth,
    type GenericEndpointContext,
    type OAuth2UserInfo,
} from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
    APIError,
    createAuthMiddleware,
    getOAuthState,
    getSessionFromCtx,
} from "better-auth/api";
import { admin, openAPI } from "better-auth/plugins";
import { defaultRoles, userAc } from "better-auth/plugins/admin/access";
import { github } from "better-auth/social-providers";
import { and, DrizzleQueryError, eq, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { discordConfigFromEnv } from "./services/discord.ts";
import { restrictQuestPollenAtSignup } from "./services/quest-restrictions.ts";
import { signupEmailDomain } from "./services/signup-domains.ts";
import { removeUserSites } from "./services/sites.ts";
import {
    captureProductEvent,
    referringSource,
    visitorCountry,
} from "./utils/product-analytics.ts";

function isDatabaseError(value: unknown): boolean {
    if (value instanceof DrizzleQueryError) return true;
    if (value instanceof Error && value.cause instanceof DrizzleQueryError)
        return true;
    const message = value instanceof Error ? value.message : value;
    return (
        typeof message === "string" && /D1_ERROR|Failed query:/.test(message)
    );
}

const DELETE_ACCOUNT_FRESH_SESSION_MS = 10 * 60 * 1000;

export function createAuth(
    env: Cloudflare.Env,
    ctx?: ExecutionContext,
    onError?: (message: string) => void,
) {
    const db = drizzle(env.DB);
    const isolatedStaging = isIsolatedStaging(env);
    const apiKeyPlugin = createApiKeyPlugin();
    const discordConfig = discordConfigFromEnv(env);
    // createAuth is request-scoped. Only the Google callback can set this.
    let verifiedGoogleEmail: string | undefined;
    // Why the provider refused this callback's code, for sign_in_failed.
    let codeRefusal: string | undefined;
    let signInName: string | undefined;
    let signInImage: string | undefined;
    let githubProfile: { id: number; username: string } | undefined;

    /** The unbanned owner of the invite link's GitHub id. */
    const findReferrer = async (
        cookie: string | null | undefined,
    ): Promise<string | undefined> => {
        const ref = Number(cookie || Number.NaN);
        if (!Number.isSafeInteger(ref)) return;
        const [referrer] = await db
            .select({
                id: userTable.id,
                banned: userTable.banned,
                banExpires: userTable.banExpires,
            })
            .from(userTable)
            .where(eq(userTable.githubId, ref))
            .limit(1);
        if (!referrer || isUserBanned(referrer)) return;
        return referrer.id;
    };

    // Connected accounts are one per provider: quests key their rewards on
    // the Discord, GitHub and Google ids, so a second link would earn them
    // again.
    const connectableProviders: Record<string, string> = {
        discord: "Discord",
        github: "GitHub",
        google: "Google",
    };

    const hasAccount = async (userId: string, providerId: string) => {
        const [account] = await db
            .select({ id: accountTable.id })
            .from(accountTable)
            .where(
                and(
                    eq(accountTable.userId, userId),
                    eq(accountTable.providerId, providerId),
                ),
            )
            .limit(1);
        return Boolean(account);
    };

    const discordConnectOnly = () =>
        new APIError("BAD_REQUEST", {
            message:
                "Discord can only be connected to an existing Pollinations account.",
        });

    const accountAlreadyConnected = (providerId: string) =>
        new APIError("BAD_REQUEST", {
            code: `${providerId.toUpperCase()}_ACCOUNT_ALREADY_CONNECTED`,
            message: `Only one ${connectableProviders[providerId]} account can be connected.`,
        });

    const assertStagingSignIn = (
        user: {
            githubId?: number | null;
            email?: string | null;
        },
        browserCallback = false,
    ) => {
        try {
            assertStagingAccess(env, user);
        } catch (error) {
            if (error instanceof StagingAccessDeniedError) {
                // Profile mapper errors bypass Better Auth's errorURL. Only
                // the browser callback redirects. Session APIs still return 403.
                if (isolatedStaging && browserCallback)
                    throw new APIError("FOUND", undefined, {
                        Location: "/error?error=staging_is_invite-only",
                    });
                throw new APIError("FORBIDDEN", { message: error.message });
            }
            throw error;
        }
    };

    const adminPlugin = admin({
        roles: { ...defaultRoles, team: userAc },
        bannedUserMessage: ACCOUNT_RESTRICTED_MESSAGE,
    });

    const oauthProviderPlugin = oauthProvider({
        loginPage: "/app/sign-in",
        selectAccount: {
            page: "/app/sign-in",
            // Confirm the existing session before signing in to a dashboard.
            shouldRedirect: () => true,
        },
        allowPublicClientPrelogin: true,
        // Only trusted internal dashboard clients are registered, so
        // consent is skipped. Explicit consent requests fail closed here.
        consentPage: "/error",
        // Clients are seeded by migrations, not managed through the public API.
        clientPrivileges: () => false,
        scopes: ["openid", "profile", "email"],
        grantTypes: ["authorization_code"],
        // Apps recheck UserInfo throughout their 12-hour session; no refresh grant.
        accessTokenExpiresIn: 43_200,
        disableJwtPlugin: true,
        customUserInfoClaims: ({ user, jwt }) => {
            const admin =
                typeof user.role === "string" &&
                user.role.split(",").some((role) => role.trim() === "admin");
            // Any sign-in method works; the role decides. Better Auth rejects a
            // token whose session expired, and sign-out clears its sid.
            return {
                role: admin && typeof jwt.sid === "string" ? "admin" : "user",
            };
        },
    });

    const openAPIPlugin = openAPI({
        disableDefaultReference: true,
    });

    function recordGithubProfile(
        profile: {
            id: string | number;
            login: string;
            name?: string | null;
            avatar_url?: string;
        },
        email?: string | null,
    ) {
        const id = Number(profile.id);
        assertStagingSignIn({ githubId: id, email }, isolatedStaging);
        signInName = profile.name?.trim() || profile.login;
        signInImage = profile.avatar_url;
        githubProfile = { id, username: profile.login };
    }

    // Staging developers can inspect D1. Save only display fields on the
    // provider account, including on subsequent logins and re-links.
    const getAccountFields = isolatedStaging
        ? async (_tokens: unknown, user: OAuth2UserInfo) => {
              // The invitation can change during the trip to the provider.
              const link = (await getOAuthState())?.link;
              if (link) {
                  const owner = await db
                      .select({
                          email: userTable.email,
                          githubId: userTable.githubId,
                      })
                      .from(userTable)
                      .where(eq(userTable.id, link.userId))
                      .get();
                  assertStagingSignIn(owner ?? {});
              }
              return {
                  providerProfile: {
                      name: user.name,
                      email: user.email,
                      emailVerified: user.emailVerified,
                      image: user.image,
                      login: githubProfile?.username,
                  },
              };
          }
        : undefined;
    function withoutStagingTokens<T extends object>(account: T) {
        if (!isolatedStaging) return;
        return {
            data: {
                ...account,
                accessToken: null,
                refreshToken: null,
                idToken: null,
            },
        };
    }

    const githubOptions = {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
    };
    return betterAuth({
        // Always anchor auth (callbacks, cookies, redirects) to the public
        // Pollinations hostname, never the Myceli upstream. The proxy
        // architecture treats *.myceli.ai as internal; direct auth flows
        // against it are intentionally non-functional.
        baseURL: env.BETTER_AUTH_URL,
        basePath: "/api/auth",
        onAPIError: {
            errorURL: "/error",
        },
        logger: {
            log: (level, ...args) => {
                // Better Auth only logs this; the error page gets invalid_code.
                if (args[0] === "Failed to validate authorization code")
                    codeRefusal = codeRefusalReason(args[1]);
                // Preserve the database alert without forwarding OAuth URLs,
                // SQL parameters or arbitrary error objects to either sink.
                const message = args.some(isDatabaseError)
                    ? "D1_ERROR"
                    : `Better Auth ${level}`;
                console[level](message);
                if (level === "error") onError?.(message);
            },
        },
        hooks: {
            // better-auth has its own freshness check on /delete-user, but it
            // scales freshAge by 1e3 twice (update-user.mjs), so the threshold
            // lands ~1000x too high and never fires. Enforce it here instead.
            before: createAuthMiddleware(async (authContext) => {
                if (
                    isolatedStaging &&
                    [
                        "/list-accounts",
                        "/link-social",
                        "/unlink-account",
                    ].includes(authContext.path)
                ) {
                    const session = await getSessionFromCtx(authContext);
                    if (session) assertStagingSignIn(session.user);
                }
                if (authContext.path === "/sign-in/social") {
                    if (authContext.body.provider === "discord")
                        throw discordConnectOnly();
                    // Infra Watch's probe stays out of the funnel it alerts on.
                    if (!authContext.headers?.has("x-infra-watch-probe"))
                        ctx?.waitUntil(
                            captureProductEvent(env, "sign_in_started", "", {
                                ...referringSource(
                                    authContext.headers,
                                    env.BETTER_AUTH_URL,
                                ),
                                ...visitorCountry(authContext.headers),
                                provider: authContext.body.provider,
                            }),
                        );
                }
                const returned = await countedReturn(authContext);
                if (returned)
                    ctx?.waitUntil(
                        captureProductEvent(env, "sign_in_returned", "", {
                            ...visitorCountry(authContext.headers),
                            ...returned,
                        }),
                    );
                const linkProvider = authContext.body?.provider;
                if (
                    authContext.path === "/link-social" &&
                    Object.hasOwn(connectableProviders, linkProvider)
                ) {
                    const session = await getSessionFromCtx(authContext);
                    if (
                        session &&
                        (await hasAccount(session.user.id, linkProvider))
                    ) {
                        throw accountAlreadyConnected(linkProvider);
                    }
                    if (session)
                        ctx?.waitUntil(
                            captureProductEvent(
                                env,
                                "link_started",
                                session.user.id,
                                {
                                    ...visitorCountry(authContext.headers),
                                    provider: linkProvider,
                                },
                            ),
                        );
                }
                if (authContext.path === "/unlink-account") {
                    const accountId = authContext.body?.accountId;
                    const session = await getSessionFromCtx(authContext);
                    if (session && typeof accountId === "string") {
                        const [account] = await db
                            .select({ providerId: accountTable.providerId })
                            .from(accountTable)
                            .where(
                                and(
                                    eq(accountTable.id, accountId),
                                    eq(accountTable.userId, session.user.id),
                                ),
                            )
                            .limit(1);
                        // Quests and community models key on users.github_id.
                        if (account?.providerId === "github")
                            throw new APIError("BAD_REQUEST", {
                                code: "GITHUB_ACCOUNT_CANNOT_BE_DISCONNECTED",
                                message:
                                    "GitHub can't be disconnected once connected.",
                            });
                        if (account?.providerId === "google") {
                            // Discord counts as an account but cannot sign in.
                            if (!(await hasAccount(session.user.id, "github")))
                                throw new APIError("BAD_REQUEST", {
                                    code: "FAILED_TO_UNLINK_LAST_ACCOUNT",
                                    message:
                                        "Keep at least one sign-in method connected.",
                                });
                            // The remaining login must have opened this session.
                            if (session.session.signInProvider !== "github")
                                throw new APIError("FORBIDDEN", {
                                    code: "GITHUB_SESSION_REQUIRED",
                                    message:
                                        "Sign in with GitHub before disconnecting Google.",
                                });
                        }
                    }
                }
                if (authContext.path !== "/delete-user") return;

                const session = await getSessionFromCtx(authContext);
                if (!session) return;

                const sessionCreatedAt = new Date(
                    session.session.createdAt,
                ).getTime();
                if (
                    Date.now() - sessionCreatedAt >
                    DELETE_ACCOUNT_FRESH_SESSION_MS
                ) {
                    throw new APIError("BAD_REQUEST", {
                        code: "SESSION_EXPIRED",
                        message:
                            "For security, sign in again before deleting your account.",
                    });
                }
            }),
            // Only an explicit connect carries link state; a sign-up or an
            // implicit join at sign-in does not. Counted here because the
            // account create hooks run after the request state is gone.
            after: createAuthMiddleware(async (authContext) => {
                // The preview serves its dashboard from get-session directly.
                // Recheck the invite even if the cookie predates a removal.
                if (isolatedStaging && authContext.path === "/get-session") {
                    const user = authContext.context.session?.user;
                    if (user) assertStagingSignIn(user);
                    return;
                }
                if (authContext.path !== "/callback/:id") return;
                const provider = authContext.params?.id ?? "";
                // A failed callback redirects to the error page with Better
                // Auth's reason (state_mismatch, invalid_code, BANNED_USER).
                // Recorded for the returns sign_in_returned counts, so Infra
                // Watch can tell a stale link from a failure of ours. Only
                // without a session: a success can redirect to a page whose
                // own URL carries ?error=.
                const error = callbackErrorCode(authContext.context.returned);
                if (error && !authContext.context.newSession) {
                    // Discord only connects, so it has no sign_in_returned.
                    const returned =
                        provider === "discord" && authContext.query?.code
                            ? { provider }
                            : await countedReturn(authContext);
                    if (returned)
                        ctx?.waitUntil(
                            captureProductEvent(env, "sign_in_failed", "", {
                                ...visitorCountry(authContext.headers),
                                ...returned,
                                reason:
                                    error === "invalid_code" && codeRefusal
                                        ? `invalid_code:${codeRefusal}`
                                        : signInFailureReason(error),
                            }),
                        );
                }
                const link = (await getOAuthState())?.link;
                if (!link) return;
                const event = (await hasAccount(link.userId, provider))
                    ? "link_completed"
                    : error === "account_already_linked_to_different_user"
                      ? "link_conflict"
                      : undefined;
                if (event)
                    ctx?.waitUntil(
                        captureProductEvent(env, event, link.userId, {
                            ...visitorCountry(authContext.headers),
                            provider,
                        }),
                    );
            }),
        },
        database: drizzleAdapter(db, {
            schema: betterAuthSchema,
            provider: "sqlite",
        }),
        session: { additionalFields: authAdditionalFields.session },
        databaseHooks: {
            session: {
                create: {
                    before: async (session, context) => {
                        const signInProvider = callbackProvider(context);
                        if (
                            signInProvider !== "google" &&
                            signInProvider !== "github"
                        )
                            return;
                        const data = {
                            ...session,
                            signInProvider,
                            signInName,
                            signInImage,
                        };
                        if (signInProvider !== "google" || !verifiedGoogleEmail)
                            return { data };
                        // Public accounts can link identities with different emails.
                        const owner = await db
                            .select({ email: userTable.email })
                            .from(userTable)
                            .where(eq(userTable.id, session.userId))
                            .get();
                        return {
                            data: {
                                ...data,
                                googleVerified:
                                    owner?.email.toLowerCase() ===
                                    verifiedGoogleEmail,
                            },
                        };
                    },
                },
            },
            user: {
                delete: {
                    // Runs for both ways to delete an account, before anything
                    // is deleted, so a failure aborts and can be retried.
                    before: async (user, context) => {
                        // A failed removal still leaves them locked out.
                        if (context?.path === "/admin/remove-user") {
                            await db.batch([
                                db
                                    .update(userTable)
                                    .set({ banned: true, banExpires: null })
                                    .where(eq(userTable.id, user.id)),
                                db
                                    .delete(betterAuthSchema.apikey)
                                    .where(
                                        eq(
                                            betterAuthSchema.apikey.referenceId,
                                            user.id,
                                        ),
                                    ),
                            ]);
                        }
                        await removeUserSites(env, user.id);
                        // Deleting the logins can outlast the removal's lock.
                        // Ends by itself in case the deletion fails.
                        await db
                            .update(userTable)
                            .set({
                                sitesLockedUntil: new Date(
                                    Date.now() + 24 * 60 * 60 * 1000,
                                ),
                            })
                            .where(eq(userTable.id, user.id));
                    },
                },
                create: {
                    // An invite link (?ref=<GitHub id>) leaves a cookie that
                    // the OAuth callback carries here; see main.tsx.
                    before: async (user, context) => {
                        const [referredBy, questPollenRestricted] =
                            await Promise.all([
                                findReferrer(
                                    context?.getCookie(INVITE_REF_COOKIE),
                                ),
                                restrictQuestPollenAtSignup(
                                    env.SETUP_HOLDS,
                                    user.email,
                                ),
                            ]);
                        return {
                            data: {
                                ...user,
                                referredBy,
                                questPollenRestricted,
                            },
                        };
                    },
                    after: async (user, context) => {
                        ctx?.waitUntil(
                            captureProductEvent(
                                env,
                                "signup_completed",
                                user.id,
                                {
                                    ...visitorCountry(context?.headers),
                                    provider: callbackProvider(context),
                                    email_domain: signupEmailDomain(user.email),
                                },
                            ),
                        );
                    },
                },
            },
            account: {
                update: {
                    before: async (account) => withoutStagingTokens(account),
                },
                create: {
                    // Also covers implicit links on sign-in, which skip
                    // the /link-social check above.
                    before: async (account) => {
                        if (
                            Object.hasOwn(
                                connectableProviders,
                                account.providerId,
                            ) &&
                            (await hasAccount(
                                account.userId,
                                account.providerId,
                            ))
                        ) {
                            // A sign-in found this account by email: name the
                            // GitHub that signs in to it.
                            if (
                                account.providerId === "github" &&
                                !(await getOAuthState())?.link
                            ) {
                                const [user] = await db
                                    .select({
                                        username: userTable.githubUsername,
                                    })
                                    .from(userTable)
                                    .where(eq(userTable.id, account.userId))
                                    .limit(1);
                                throw new APIError("BAD_REQUEST", {
                                    code: "EMAIL_ACCOUNT_HAS_GITHUB",
                                    message: user?.username ?? "",
                                });
                            }
                            throw accountAlreadyConnected(account.providerId);
                        }
                        return withoutStagingTokens(account);
                    },
                    after: async (account) => {
                        if (account.providerId !== "github") return;
                        // These authorization fields stay read-only in Better
                        // Auth, so persist the verified provider profile here.
                        const githubId = Number(account.accountId);
                        const githubUsername =
                            githubProfile?.id === githubId
                                ? githubProfile.username
                                : undefined;
                        const update = db
                            .update(userTable)
                            .set({ githubId, githubUsername })
                            .where(eq(userTable.id, account.userId));
                        if (githubUsername) {
                            await db.batch([
                                releaseGithubUsername(
                                    db,
                                    account.userId,
                                    githubUsername,
                                ),
                                update,
                            ]);
                        } else {
                            await update;
                        }
                    },
                },
            },
        },
        advanced: {
            // Cloudflare sets CF-Connecting-IP. A client-sent X-Forwarded-For
            // makes the chain ambiguous and drops it into one shared bucket.
            ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
            // Configure background tasks for Cloudflare Workers
            // Required for deferUpdates to work properly
            backgroundTasks: ctx
                ? {
                      handler: (promise: Promise<unknown>) => {
                          ctx.waitUntil(
                              promise.catch(() => {
                                  // Silently ignore - these are non-critical tracking updates
                                  // (lastRequest, requestCount) that fail due to D1 contention
                                  // under high concurrent load. Auth still works correctly.
                              }),
                          );
                      },
                  }
                : undefined,
        },

        trustedOrigins: isolatedStaging
            ? [STAGING_WORKERS.enter]
            : [
                  ...AUTH_TRUSTED_ORIGINS,
                  "http://localhost:3000",
                  "http://127.0.0.1:3000",
                  ...(env.ENVIRONMENT === "production"
                      ? []
                      : [
                            "http://localhost:3457",
                            "http://localhost:4180",
                            "http://localhost:4000",
                        ]),
              ],
        user: {
            additionalFields: authAdditionalFields.user,
            deleteUser: { enabled: true },
        },
        account: {
            additionalFields: isolatedStaging
                ? {
                      providerProfile: { type: "json", required: false },
                  }
                : undefined,
            accountLinking: {
                allowDifferentEmails: true,
                // Better Auth requires this to link Discord accounts without a
                // verified email. The Discord profile mapper limits it to
                // linkSocial callbacks.
                trustedProviders: discordConfig ? ["discord"] : [],
            },
        },
        socialProviders: {
            github: {
                ...githubOptions,
                getAccountFields,
                prompt: isolatedStaging ? "select_account" : undefined,
                // The raw profile does not include GitHub's email verification.
                // Reuse Better Auth's lookup before admitting an email invite.
                getUserInfo: isolatedStaging
                    ? async (tokens) => {
                          const info =
                              await github(githubOptions).getUserInfo(tokens);
                          if (!info) return null;
                          recordGithubProfile(
                              info.data,
                              info.user.emailVerified ? info.user.email : null,
                          );
                          return info;
                      }
                    : undefined,
                mapProfileToUser: (profile) => {
                    recordGithubProfile(profile, profile.email);
                    return {};
                },
            },
            google: {
                getAccountFields,
                clientId: env.GOOGLE_CLIENT_ID,
                clientSecret: env.GOOGLE_CLIENT_SECRET,
                prompt: "select_account",
                mapProfileToUser: (profile) => {
                    if (isolatedStaging && !profile.email_verified) {
                        throw new APIError("FORBIDDEN", {
                            message: "Verified email required",
                        });
                    }
                    signInName = profile.name?.trim() || undefined;
                    signInImage = profile.picture;
                    verifiedGoogleEmail =
                        profile.email_verified === true
                            ? profile.email.toLowerCase()
                            : undefined;
                    assertStagingSignIn({ email: profile.email }, true);
                    return {};
                },
            },
            ...(discordConfig && {
                discord: {
                    clientId: discordConfig.clientId,
                    clientSecret: discordConfig.clientSecret,
                    disableSignUp: true,
                    mapProfileToUser: async (profile) => {
                        // OAuth state names no provider, so a GitHub or
                        // Google sign-in state can complete a Discord
                        // callback, where trusted Discord would sign in by its
                        // unverified email. Only allow links. Account info
                        // calls this without state.
                        const state = await getOAuthState();
                        if (state && !state.link) throw discordConnectOnly();
                        return {
                            // Better Auth requires an email even when
                            // explicitly linking a phone-only Discord account.
                            email:
                                profile.email ??
                                `${profile.id}@discord.invalid`,
                        };
                    },
                },
            }),
        },
        plugins: [
            adminPlugin,
            oauthProviderPlugin,
            apiKeyPlugin,
            githubProfileSyncPlugin(env, ctx),
            openAPIPlugin,
        ],
        telemetry: { enabled: false },
    });
}

/**
 * GitHub handles are reused after a rename, and community model ids are
 * community/<handle>/<name>. Before a user takes a handle, clear it from any
 * other account that still holds it; the unique index rejects duplicates.
 */
function releaseGithubUsername(
    db: ReturnType<typeof drizzle>,
    userId: string,
    githubUsername: string,
) {
    return db
        .update(userTable)
        .set({ githubUsername: null })
        .where(
            and(
                sql`lower(${userTable.githubUsername}) = lower(${githubUsername})`,
                ne(userTable.id, userId),
            ),
        );
}

export type Auth = ReturnType<typeof createAuth>;
export type Session = Auth["$Infer"]["Session"]["session"];
export type User = Auth["$Infer"]["Session"]["user"];

function githubProfileSyncPlugin(
    env: Cloudflare.Env,
    executionCtx?: ExecutionContext,
): BetterAuthPlugin {
    return {
        id: "github-profile-sync",
        init: () => ({
            options: {
                databaseHooks: {
                    session: {
                        create: {
                            after: onAfterSessionCreate(env, executionCtx),
                        },
                    },
                },
            } satisfies Partial<BetterAuthOptions>,
        }),
    } satisfies BetterAuthPlugin;
}

/**
 * Sync platform name and github_username on every login.
 * GitHub usernames and display names are mutable — users can rename their account.
 * We fetch the current profile from GitHub API using the immutable github_id
 * and update D1 if it changed. Non-blocking via waitUntil.
 *
 * Users who signed in with Google and never connected GitHub have no
 * github_id; they are skipped.
 */
// The ?error= codes a GitHub or Google callback can fail with: Better Auth
// 1.7.29's (oauth2/errors.mjs, state.mjs, the callback route's lowercased
// result errors), the admin plugin's ban and our own hooks'. Anything else
// is "other", since a provider's redirect can carry any string.
const SIGN_IN_FAILURE_REASONS = new Set([
    "state_not_found",
    "state_mismatch",
    "state_invalid",
    "internal_server_error",
    "no_code",
    "oauth_provider_not_found",
    "issuer_missing",
    "issuer_mismatch",
    "invalid_code",
    "nonce_binding_missing",
    "unable_to_get_user_info",
    "no_callback_url",
    "unable_to_link_account",
    "email_does_not_match",
    "account_already_linked_to_different_user",
    "email_not_found",
    "email_not_verified",
    "signup_disabled",
    "unable_to_create_user",
    "unable_to_create_session",
    "account_not_linked",
    "access_denied",
    "BANNED_USER",
    "EMAIL_ACCOUNT_HAS_GITHUB",
    "GITHUB_ACCOUNT_ALREADY_CONNECTED",
    "GOOGLE_ACCOUNT_ALREADY_CONNECTED",
]);
export function signInFailureReason(error: string): string {
    return SIGN_IN_FAILURE_REASONS.has(error) ? error : "other";
}

// The token endpoint's error codes (RFC 6749, section 5.2).
const TOKEN_ERRORS = new Set([
    "invalid_request",
    "invalid_client",
    "invalid_grant",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
]);

// Only a known code or the HTTP status: the rest of the response can hold
// anything.
function codeRefusalReason(refusal: unknown): string {
    const { error, status } = (refusal ?? {}) as Record<string, unknown>;
    if (typeof error === "string" && TOKEN_ERRORS.has(error)) return error;
    return typeof status === "number" ? `http_${status}` : "other";
}

// The ?error= of the redirect a failed OAuth callback returns. The redirect
// is better-call's APIError, a different class from better-auth/api's.
function callbackErrorCode(returned: unknown): string | null {
    const headers = (returned as { headers?: unknown } | undefined)?.headers;
    const location =
        headers instanceof Headers ? headers.get("location") : null;
    return location
        ? new URL(location, "http://localhost").searchParams.get("error")
        : null;
}

// Analytics for a GitHub or Google callback that counts as a sign-in
// return. The path is the route pattern, not the resolved URL, so
// the provider comes from params. Only with a code: a denial at the provider
// comes back without one and is a loss on their side, not a failure of our
// callback. Nor is a callback from a start this browser already replaced:
// Better Auth keeps one state cookie and rejects the older callback by
// design. A missing cookie still counts.
async function countedReturn(context: GenericEndpointContext) {
    const provider = callbackProvider(context);
    if (!["github", "google"].includes(provider) || !context.query?.code)
        return;
    const latest = await context.getSignedCookie(
        context.context.createAuthCookie("state").name,
        context.context.secret,
    );
    const state = context.query.state;
    if (latest && latest !== state) return;
    // Better Auth draws a new state per start. Tag retries even after the
    // cookie is gone, without sending OAuth state or code to analytics.
    const flow_id =
        typeof state === "string" && state
            ? createHmac(
                  "sha256",
                  `pollinations-signin:v1\0${context.context.secret}`,
              )
                  .update(state)
                  .digest("hex")
            : undefined;
    return { provider, flow_id };
}

// The provider of an OAuth callback; "" for sessions from other flows, such
// as the CLI device flow.
function callbackProvider(context?: GenericEndpointContext | null): string {
    return context?.path === "/callback/:id" ? (context.params?.id ?? "") : "";
}

export function onAfterSessionCreate(
    env: Cloudflare.Env,
    executionCtx?: ExecutionContext,
) {
    return async (
        session: { userId: string },
        ctx?: GenericEndpointContext | null,
    ) => {
        executionCtx?.waitUntil(
            captureProductEvent(env, "sign_in_completed", session.userId, {
                ...visitorCountry(ctx?.headers),
                provider: callbackProvider(ctx),
            }),
        );
        executionCtx?.waitUntil(
            (async () => {
                try {
                    const db = drizzle(env.DB);
                    const [user] = await db
                        .select({
                            name: userTable.name,
                            githubId: userTable.githubId,
                            githubUsername: userTable.githubUsername,
                        })
                        .from(userTable)
                        .where(eq(userTable.id, session.userId))
                        .limit(1);

                    const githubId = user?.githubId;
                    if (!githubId) return;

                    // OAuth client_id/secret Basic auth is rejected by GitHub
                    // (401); the App installation token is the authenticated path.
                    const headers: Record<string, string> = {
                        Accept: "application/vnd.github+json",
                        "User-Agent": "pollinations-enter",
                        "X-GitHub-Api-Version": "2022-11-28",
                        Authorization: `token ${
                            env.ENVIRONMENT === "test"
                                ? "mock_github_auth_token"
                                : await getInstallationToken(
                                      githubAppCredentialsFromEnv(env),
                                      "pollinations",
                                  )
                        }`,
                    };
                    const res = await fetch(
                        `https://api.github.com/user/${githubId}`,
                        { headers },
                    );
                    if (!res.ok) {
                        console.error(
                            `[github-profile-sync] GitHub API ${res.status} for user ${githubId}`,
                        );
                        return;
                    }

                    const profile = (await res.json()) as {
                        login: string;
                        name?: string | null;
                    };
                    const githubName = profile.name || profile.login;

                    if (
                        profile.login &&
                        (profile.login !== user?.githubUsername ||
                            githubName !== user?.name)
                    ) {
                        await db.batch([
                            releaseGithubUsername(
                                db,
                                session.userId,
                                profile.login,
                            ),
                            db
                                .update(userTable)
                                .set({
                                    githubUsername: profile.login,
                                    name: githubName,
                                })
                                .where(eq(userTable.id, session.userId)),
                        ]);
                    }
                } catch {
                    console.error(
                        "[github-profile-sync] failed for session",
                        session.userId,
                    );
                }
            })(),
        );
    };
}
