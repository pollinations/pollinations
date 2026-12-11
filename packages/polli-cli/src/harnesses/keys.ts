import { keyIsValid, loginWithDeviceFlow } from "../commands/auth.js";
import { gen } from "../lib/api.js";
import { resolveApiKey } from "../lib/config.js";
import { printInfo, printSuccess } from "../lib/output.js";
import { createSessionKey, revokeHarnessSession } from "./session.js";
import type { HarnessContext, HarnessOnOptions } from "./types.js";

/**
 * Key the harness will call gen with: the one already in its config if still
 * valid, otherwise a child key named after the harness, minted from the polli
 * login (logging in first if needed). A login that can't create keys, like the
 * one gen writes into a sandbox, is the harness's key itself, and so is one
 * with a credit budget, which a key it creates would have to split.
 *
 * `accountPermissions` are forwarded to the key creation endpoint. Harness
 * integrations that surface usage or balance (like the Pollinations OpenCode
 * plugin) need `usage` on the dedicated key, or their quota reads fail.
 *
 * With `--session` the harness always gets a new expiring child key, and a
 * login that can't make one is refused rather than handed to the agent.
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
        "browser" | "session" | "sessionTtl" | "sessionBudget" | "sessionModels"
    >,
): Promise<string> => {
    // Leaving session mode replaces the session key instead of reusing it.
    if (!options.session) await revokeHarnessSession(ctx, harness.id);
    const existing = harness.existingKey;
    if (!options.session && existing && (await keyIsValid(existing))) {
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
        expiresIn: number | null;
    }>("/account/key", { apiKey: accountKey });
    const canCreateKeys = login.permissions.account?.includes("keys");
    if (options.session) {
        if (!canCreateKeys) {
            throw new Error(
                "--session needs a polli login that can create keys. Run `polli auth login`, or drop --session.",
            );
        }
        if (login.pollenBudget != null && options.sessionBudget == null) {
            throw new Error(
                "The polli login has a budget. Pass --session-budget to give the session part of it.",
            );
        }
        return createSessionKey(
            ctx,
            harness,
            { key: accountKey, expiresIn: login.expiresIn },
            options,
        );
    }
    if (!canCreateKeys) {
        printInfo(
            `${harness.label} uses the polli login, which can't create keys.`,
        );
        return accountKey;
    }
    if (login.pollenBudget != null) {
        printInfo(`${harness.label} uses the polli login and its budget.`);
        return accountKey;
    }
    const name = `polli-harness-${harness.id}`;
    const created = await gen<{ key: string }>("/account/keys", {
        method: "POST",
        apiKey: accountKey,
        body: {
            name,
            type: "secret",
            ...(harness.accountPermissions
                ? { accountPermissions: harness.accountPermissions }
                : {}),
        },
    });
    printSuccess(`Created API key "${name}" for ${harness.label}.`);
    return created.key;
};
