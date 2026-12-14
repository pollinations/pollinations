import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keyIsValid, loginWithDeviceFlow } from "../commands/auth.js";
import { keyLimits } from "../commands/keys.js";
import { gen } from "../lib/api.js";
import { resolveApiKey } from "../lib/config.js";
import { printInfo, printSuccess, printWarn } from "../lib/output.js";
import { writeTextAtomic } from "./fs.js";
import type { HarnessContext, HarnessOnOptions } from "./types.js";

/** Ids of the keys polli minted, by harness, oldest first; never the keys. */
type HarnessKeys = Record<string, string[]>;

const keysPath = (ctx: HarnessContext) =>
    join(ctx.home, ".pollinations", "harness-keys.json");

/** The file's string-array key ids, and whether any recorded ids were lost. */
type KeyIdsFile = { keys: HarnessKeys; lossy: boolean };

// Only setHarnessKeyIds writes this file, so anything but an object of
// string arrays is foreign state: a truncated write, a disk error, a hand
// edit — the same class config.ts guards credentials.json against. Such
// a file must not crash `on`/`off`, and `off` must not silently skip
// revocation when the ids it needs were lost.
const parseKeyIds = (ctx: HarnessContext): KeyIdsFile => {
    let text: string;
    try {
        text = readFileSync(keysPath(ctx), "utf-8");
    } catch {
        // No file yet: nothing was minted.
        return { keys: {}, lossy: false };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { keys: {}, lossy: true };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return { keys: {}, lossy: true };
    const keys: HarnessKeys = {};
    let lossy = false;
    for (const [harnessId, ids] of Object.entries(parsed)) {
        if (Array.isArray(ids) && ids.every((id) => typeof id === "string"))
            keys[harnessId] = ids;
        else lossy = true;
    }
    return { keys, lossy };
};

const readKeys = (ctx: HarnessContext): HarnessKeys => parseKeyIds(ctx).keys;

const setHarnessKeyIds = (
    ctx: HarnessContext,
    harnessId: string,
    ids: string[],
) => {
    const { [harnessId]: _, ...rest } = readKeys(ctx);
    const keys = ids.length > 0 ? { ...rest, [harnessId]: ids } : rest;
    writeTextAtomic(keysPath(ctx), JSON.stringify(keys, null, 2), 0o600);
};

export const harnessKeyIds = (ctx: HarnessContext, harnessId: string) =>
    readKeys(ctx)[harnessId] ?? [];

/**
 * Revoke keys polli minted for the harness (all of them by default). Best
 * effort: a key that fails to revoke stays recorded so a later `off` can
 * retry, and a failure never blocks disconnecting the harness. A 404 means
 * the current account cannot see the key — already revoked or expired, or
 * minted under a different account, where it may still be live — so it is
 * reported, never counted as revoked.
 */
export const revokeHarnessKeys = async (
    ctx: HarnessContext,
    harnessId: string,
    ids = harnessKeyIds(ctx, harnessId),
): Promise<number> => {
    if (ids.length === 0) {
        // Recorded ids were lost to an unreadable file: say so instead of
        // restoring the config while polli's minted keys stay live.
        if (parseKeyIds(ctx).lossy)
            printWarn(
                `Could not read ${keysPath(
                    ctx,
                )}; keys minted for ${harnessId} may stay live. Run \`polli keys list\` and revoke "polli-harness-${harnessId}" keys with \`polli keys revoke <id>\`.`,
            );
        return 0;
    }
    const failed: string[] = [];
    const absent: string[] = [];
    for (const id of ids) {
        try {
            await gen(`/account/keys/${id}`, { method: "DELETE" });
        } catch (error) {
            // 404: the key is not visible to the current account. The server
            // scopes key lookups to the caller, so this covers "already
            // revoked/expired" and "minted under a different account (and
            // possibly still live there)" — only the first is safe to assume.
            if ((error as { status?: number }).status === 404) {
                absent.push(id);
            } else {
                failed.push(id);
            }
        }
    }
    setHarnessKeyIds(
        ctx,
        harnessId,
        harnessKeyIds(ctx, harnessId).filter(
            (id) => !ids.includes(id) || failed.includes(id),
        ),
    );
    if (absent.length > 0) {
        printWarn(
            `API key ${absent.join(", ")} was not found under the current account. It may already be revoked or expired — or it was minted under a different account and may still be live there; run \`polli keys revoke <id>\` from that account (or the dashboard) to be sure.`,
        );
    }
    if (failed.length > 0) {
        printWarn(
            `Could not revoke API key ${failed.join(", ")}; \`off\` retries, or run \`polli keys revoke <id>\`.`,
        );
    }
    return ids.length - failed.length - absent.length;
};

/**
 * Key the harness will call gen with: the one already in its config if still
 * valid, otherwise a child key named after the harness, minted from the polli
 * login (logging in first if needed). A login that can't create keys, like the
 * one gen writes into a sandbox, is the harness's key itself, and so is one
 * with a credit budget, which a key it creates would have to split.
 *
 * `--expires-in`, `--budget` and `--models` always mint a new key with those
 * limits; a login that can't make one is refused rather than handed to the
 * harness. Minted keys are recorded so `polli harness` can revoke them.
 *
 * `accountPermissions` are forwarded to the key creation endpoint. Harness
 * integrations that surface usage or balance (like the Pollinations OpenCode
 * plugin) need `usage` on the dedicated key, or their quota reads fail.
 */
export const resolveHarnessKey = async (
    ctx: HarnessContext,
    harness: {
        id: string;
        label: string;
        existingKey: string | null;
        accountPermissions?: string[];
    },
    options: Pick<
        HarnessOnOptions,
        "browser" | "expiresIn" | "budget" | "models"
    >,
): Promise<string> => {
    const limits = keyLimits(options);
    const limited = Object.keys(limits).length > 0;
    const existing = harness.existingKey;
    if (!limited && existing && (await keyIsValid(existing))) {
        printInfo(
            `Reusing the Pollinations key already stored for ${harness.label}.`,
        );
        return existing;
    }

    const accountKey =
        resolveApiKey() ??
        (await loginWithDeviceFlow({ browser: options.browser }));
    const login = await gen<{
        permissions: { account: string[] | null };
        pollenBudget: number | null;
    }>("/account/key", { apiKey: accountKey });
    if (!login.permissions.account?.includes("keys")) {
        if (limited) {
            throw new Error(
                "--expires-in, --budget and --models need a polli login that can create keys. Run `polli auth login`, or drop them.",
            );
        }
        printInfo(
            `${harness.label} uses the polli login, which can't create keys.`,
        );
        return accountKey;
    }
    if (login.pollenBudget != null && limits.pollenBudget === undefined) {
        if (limited) {
            throw new Error(
                "The polli login has a budget. Pass --budget to give the harness key part of it.",
            );
        }
        printInfo(`${harness.label} uses the polli login and its budget.`);
        return accountKey;
    }
    const name = `polli-harness-${harness.id}`;
    const created = await gen<{
        id: string;
        key: string;
        expiresAt: string | null;
    }>("/account/keys", {
        method: "POST",
        apiKey: accountKey,
        body: {
            name,
            type: "secret",
            ...limits,
            accountPermissions: harness.accountPermissions,
        },
    });
    setHarnessKeyIds(ctx, harness.id, [
        ...harnessKeyIds(ctx, harness.id),
        created.id,
    ]);
    printSuccess(
        `Created API key "${name}" for ${harness.label}${
            created.expiresAt ? `, valid until ${created.expiresAt}` : ""
        }.`,
    );
    return created.key;
};
