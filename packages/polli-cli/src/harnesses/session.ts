import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gen } from "../lib/api.js";
import { printSuccess, printWarn } from "../lib/output.js";
import type { HarnessContext, HarnessOnOptions } from "./types.js";

/** Default lifetime for a key minted for one harness session. */
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;

/** Session keys by harness id: only the key id and expiry, never the key. */
type Sessions = Record<string, { keyId: string; expiresAt: string }>;

const sessionsPath = (ctx: HarnessContext) =>
    join(ctx.home, ".pollinations", "harness-sessions.json");

const readSessions = (ctx: HarnessContext): Sessions => {
    try {
        return JSON.parse(readFileSync(sessionsPath(ctx), "utf-8"));
    } catch {
        return {};
    }
};

const writeSessions = (ctx: HarnessContext, sessions: Sessions) => {
    const path = sessionsPath(ctx);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(sessions, null, 2), { mode: 0o600 });
};

export const readHarnessSession = (ctx: HarnessContext, harnessId: string) =>
    readSessions(ctx)[harnessId] ?? null;

/**
 * Mint a child key for one harness session with its own expiry, and
 * optionally its own budget and models, then revoke the harness's previous
 * session key. `off` or the next `on` revokes it early; expiry is the backstop.
 */
export const createSessionKey = async (
    ctx: HarnessContext,
    harness: { id: string; label: string; accountPermissions?: string[] },
    login: { key: string; expiresIn: number | null },
    options: Pick<
        HarnessOnOptions,
        "sessionTtl" | "sessionBudget" | "sessionModels"
    >,
): Promise<string> => {
    const name = `polli-harness-${harness.id}-session`;
    const ttl = options.sessionTtl ?? DEFAULT_SESSION_TTL_SECONDS;
    const created = await gen<{ id: string; key: string; expiresAt: string }>(
        "/account/keys",
        {
            method: "POST",
            apiKey: login.key,
            body: {
                name,
                type: "secret",
                // A key can't outlive the login that creates it; the margin
                // covers the time between reading its expiry and this request.
                expiresIn:
                    login.expiresIn == null
                        ? ttl
                        : Math.min(ttl, login.expiresIn - 60),
                pollenBudget: options.sessionBudget,
                allowedModels: options.sessionModels,
                accountPermissions: harness.accountPermissions,
            },
        },
    );
    await revokeHarnessSession(ctx, harness.id);
    writeSessions(ctx, {
        ...readSessions(ctx),
        [harness.id]: { keyId: created.id, expiresAt: created.expiresAt },
    });
    printSuccess(
        `Created API key "${name}" for ${harness.label}, valid until ${created.expiresAt}.`,
    );
    return created.key;
};

const forgetSession = (ctx: HarnessContext, harnessId: string) => {
    const { [harnessId]: _, ...rest } = readSessions(ctx);
    writeSessions(ctx, rest);
};

/**
 * Revoke the harness's recorded session key, if any. Best effort: a failure
 * keeps the record so a later `off` can retry, and never blocks disconnecting
 * the harness because the key expires on its own.
 */
export const revokeHarnessSession = async (
    ctx: HarnessContext,
    harnessId: string,
): Promise<boolean> => {
    const session = readHarnessSession(ctx, harnessId);
    if (!session) return false;
    try {
        await gen(`/account/keys/${session.keyId}`, { method: "DELETE" });
        forgetSession(ctx, harnessId);
        return true;
    } catch (error) {
        // 404: already expired or revoked.
        if ((error as { status?: number }).status === 404) {
            forgetSession(ctx, harnessId);
        } else {
            printWarn(
                `Could not revoke the session key ${session.keyId}; it expires at ${session.expiresAt}.`,
            );
        }
        return false;
    }
};
