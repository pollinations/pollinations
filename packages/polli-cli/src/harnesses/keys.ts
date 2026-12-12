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

const readKeys = (ctx: HarnessContext): HarnessKeys => {
    try {
        return JSON.parse(readFileSync(keysPath(ctx), "utf-8"));
    } catch {
        return {};
    }
};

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
 * retry, and a failure never blocks disconnecting the harness.
 */
export const revokeHarnessKeys = async (
    ctx: HarnessContext,
    harnessId: string,
    ids = harnessKeyIds(ctx, harnessId),
): Promise<number> => {
    if (ids.length === 0) return 0;
    const failed: string[] = [];
    for (const id of ids) {
        if (!/^[A-Za-z0-9_-]+$/.test(id)) {
            failed.push(id);
            continue;
        }
        try {
            await gen(`/account/keys/${encodeURIComponent(id)}`, {
                method: "DELETE",
            });
        } catch (error) {
            // 404: already expired or revoked.
            if ((error as { status?: number }).status !== 404) failed.push(id);
        }
    }
    setHarnessKeyIds(
        ctx,
        harnessId,
        harnessKeyIds(ctx, harnessId).filter(
            (id) => !ids.includes(id) || failed.includes(id),
        ),
    );
    if (failed.length > 0) {
        printWarn(
            `Could not revoke API key ${failed.join(", ")}; \`off\` retries, or run \`polli keys revoke <id>\`.`,
        );
    }
    return ids.length - failed.length;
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
