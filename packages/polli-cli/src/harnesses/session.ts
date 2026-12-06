import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginWithDeviceFlow } from "../commands/auth.js";
import { gen } from "../lib/api.js";
import { resolveApiKey } from "../lib/config.js";
import { printInfo, printSuccess } from "../lib/output.js";
import type { HarnessContext, HarnessOnOptions } from "./types.js";

/** Default lifetime for a key minted for one harness session. */
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;

interface HarnessSession {
    keyId: string;
    expiresAt: string;
    createdAt: string;
    budget: number | null;
}

type SessionState = Record<string, HarnessSession>;

interface LoginKey {
    key: string;
    permissions: { account: string[] | null };
    pollenBudget: number | null;
}

const statePath = (ctx: HarnessContext) =>
    join(ctx.home, ".pollinations", "harness-sessions.json");

const readState = (ctx: HarnessContext): SessionState => {
    if (!existsSync(statePath(ctx))) return {};
    try {
        return JSON.parse(
            readFileSync(statePath(ctx), "utf-8"),
        ) as SessionState;
    } catch {
        return {};
    }
};

const writeState = (ctx: HarnessContext, state: SessionState) => {
    const path = statePath(ctx);
    mkdirSync(join(ctx.home, ".pollinations"), {
        recursive: true,
        mode: 0o700,
    });
    writeFileSync(path, JSON.stringify(state, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
    });
};

const loginKey = async (options: HarnessOnOptions): Promise<LoginKey> => {
    const key =
        resolveApiKey() ??
        (await loginWithDeviceFlow({ browser: options.browser }));
    const info = await gen<{
        permissions: { account: string[] | null };
        pollenBudget: number | null;
    }>("/account/key", { apiKey: key });
    return { key, ...info };
};

const humanTtl = (seconds: number) => {
    if (seconds % 3600 === 0) {
        const hours = seconds / 3600;
        return `${hours} hour${hours === 1 ? "" : "s"}`;
    }
    if (seconds % 60 === 0) {
        const minutes = seconds / 60;
        return `${minutes} minute${minutes === 1 ? "" : "s"}`;
    }
    return `${seconds} seconds`;
};

/**
 * Mint a child key for one harness session: bounded by the login's
 * permissions, with its own expiry and optionally its own budget, so an agent
 * gets a credential that stops working when the session does. The key is
 * recorded next to the harness config so `off` (or the next `on`) can revoke
 * it early; expiry alone is the backstop.
 */
export const mintHarnessSessionKey = async (
    ctx: HarnessContext,
    harness: { id: string; label: string },
    options: HarnessOnOptions,
): Promise<string> => {
    const login = await loginKey(options);
    if (!login.permissions.account?.includes("keys")) {
        printInfo(
            `The polli login can't create keys, so ${harness.label} uses it directly.`,
        );
        return login.key;
    }
    const budget = options.sessionBudget ?? null;
    if (login.pollenBudget != null && budget == null) {
        printInfo(
            `The polli login has a budget, so ${harness.label} uses it directly. Pass --session-budget to split it.`,
        );
        return login.key;
    }
    if (
        budget != null &&
        login.pollenBudget != null &&
        budget > login.pollenBudget
    ) {
        printInfo(
            `The session budget is larger than the login's remaining budget ($${login.pollenBudget}); ${harness.label} uses the login directly.`,
        );
        return login.key;
    }

    // A new session replaces the harness's previous one: revoke its key now
    // instead of waiting for expiry.
    await revokeHarnessSession(ctx, harness.id);

    const expiresIn = options.sessionTtl ?? DEFAULT_SESSION_TTL_SECONDS;
    const name = `polli-harness-${harness.id}-session`;
    const created = await gen<{
        id: string;
        key: string;
        expiresAt: string | null;
    }>("/account/keys", {
        method: "POST",
        apiKey: login.key,
        body: {
            name,
            type: "secret",
            expiresIn,
            ...(budget != null ? { pollenBudget: budget } : {}),
            ...(options.sessionModels
                ? { allowedModels: options.sessionModels }
                : {}),
        },
    });

    const state = readState(ctx);
    state[harness.id] = {
        keyId: created.id,
        expiresAt:
            created.expiresAt ??
            new Date(Date.now() + expiresIn * 1000).toISOString(),
        createdAt: new Date().toISOString(),
        budget,
    };
    writeState(ctx, state);

    printSuccess(
        `Created API key "${name}" for ${harness.label}, valid for ${humanTtl(expiresIn)}.`,
    );
    return created.key;
};

/**
 * Revoke the harness's recorded session key, if any. Best effort: an expired
 * or already revoked key still clears the record, and a network failure never
 * blocks disconnecting the harness because the key expires on its own.
 */
export const revokeHarnessSession = async (
    ctx: HarnessContext,
    harnessId: string,
): Promise<boolean> => {
    const state = readState(ctx);
    const session = state[harnessId];
    if (!session) return false;
    delete state[harnessId];
    writeState(ctx, state);

    const key = resolveApiKey();
    if (!key) return false;
    try {
        await gen(`/account/keys/${session.keyId}`, {
            method: "DELETE",
            apiKey: key,
        });
        return true;
    } catch (error) {
        const status = (error as { status?: number }).status;
        if (status !== 404) {
            printInfo(
                `Could not revoke the session key ${session.keyId}; it expires at ${session.expiresAt}.`,
            );
        }
        return status === 404;
    }
};

/** Session recorded for a harness, for status output and tests. */
export const readHarnessSession = (
    ctx: HarnessContext,
    harnessId: string,
): { expiresAt: string; budget: number | null } | null => {
    const session = readState(ctx)[harnessId];
    if (!session) return null;
    return { expiresAt: session.expiresAt, budget: session.budget };
};
