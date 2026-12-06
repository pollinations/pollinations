import { keyIsValid, loginWithDeviceFlow } from "../commands/auth.js";
import { gen } from "../lib/api.js";
import { resolveApiKey } from "../lib/config.js";
import { printInfo, printSuccess } from "../lib/output.js";
import type { HarnessOnOptions } from "./types.js";

/**
 * Key the harness will call gen with: the one already in its config if still
 * valid, otherwise a child key named after the harness, minted from the polli
 * login (logging in first if needed). A login that can't create keys, like the
 * one gen writes into a sandbox, is the harness's key itself, and so is one
 * with a pollen budget, which a key it creates would have to split.
 *
 * `accountPermissions` are forwarded to the key creation endpoint. Harness
 * integrations that surface usage or balance (like the Pollinations OpenCode
 * plugin) need `usage` on the dedicated key, or their quota reads fail.
 */
export const resolveHarnessKey = async (
    harness: {
        id: string;
        label: string;
        existingKey: string | null;
        accountPermissions?: string[];
    },
    options: Pick<HarnessOnOptions, "browser" | "sessionKey">,
): Promise<string> => {
    // A key minted for this run by the harness command: no reuse, no
    // validation round trip. It is already bounded by the login's
    // permissions, models and expiry.
    if (options.sessionKey) {
        return options.sessionKey;
    }
    const existing = harness.existingKey;
    if (existing && (await keyIsValid(existing))) {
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
