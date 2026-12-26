import chalk from "chalk";
import { Command } from "commander";
import { gen, requireKey } from "../lib/api.js";
import { ENTER_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
    printWarn,
} from "../lib/output.js";

interface KeyInfo {
    id: string;
    name: string;
    start: string;
    prefix: string;
    createdAt: string;
    expiresAt: string | null;
    lastRequest: string | null;
    permissions: {
        models?: string[];
        account?: string[];
    } | null;
    metadata: Record<string, unknown> | null;
    pollenBalance: number | null;
    questPollenOnly: boolean;
    enabled: boolean;
}

interface CreateKeyResponse {
    id: string;
    key: string;
    name: string;
    type: string;
    prefix: string;
    expiresAt: string | null;
    permissions: { models?: string[]; account?: string[] } | null;
    pollenBudget: number | null;
    questPollenOnly: boolean;
    metadata?: Record<string, unknown> | null;
}

interface SingleKeyInfo {
    valid: boolean;
    type: string;
    name: string | null;
    expiresAt: string | null;
    permissions: { models?: string[]; account?: string[] } | null;
    pollenBudget: number | null;
    questPollenOnly?: boolean;
}

const MODELS_HELP =
    "Models the key can use: categories (text, image, video, audio, 3d, embedding, realtime, decision, safety) or model IDs from `polli models`. A category includes models added later; a model ID allows only that model";

const QUEST_ONLY_HELP =
    "This key only spends Quest credit. Paid-only models are unavailable. This key skips paid-only backups when the shared daily Quest budget cannot cover them. Realtime backups always charge your paid balance, so this key skips them too.";

/** Key limits shared by `keys create`, `keys update` and `harness <id> on`. */
export const addKeyLimitOptions = (command: Command) =>
    command
        .option("--expires-in <seconds>", "Expiry in seconds")
        .option("--models <models...>", MODELS_HELP)
        .option("--budget <dollars>", "Budget cap in US dollars");

/** Validate the key limit flags into key body fields. `--no-models` and `--no-budget` (false) allow no models and clear the budget. */
export const keyLimits = (opts: {
    expiresIn?: string;
    models?: string[] | false;
    budget?: string | false;
}) => {
    const limits: {
        expiresIn?: number;
        allowedModels?: string[];
        pollenBudget?: number | null;
    } = {};
    if (opts.expiresIn !== undefined) {
        const expiresIn = Number(opts.expiresIn);
        if (!Number.isInteger(expiresIn) || expiresIn < 1) {
            fail("--expires-in must be a whole number of seconds above 0");
        }
        const expiresAt = new Date(
            (Math.floor(Date.now() / 1000) + expiresIn) * 1000,
        );
        if (!(expiresAt.getUTCFullYear() <= 9999)) {
            fail("--expires-in is too far in the future");
        }
        limits.expiresIn = expiresIn;
    }
    if (opts.models !== undefined) limits.allowedModels = opts.models || [];
    if (opts.budget === false) limits.pollenBudget = null;
    else if (opts.budget !== undefined) {
        const budget = Number(opts.budget);
        if (!opts.budget.trim() || !Number.isFinite(budget) || budget < 0) {
            fail("--budget must be a non-negative number");
        }
        limits.pollenBudget = budget;
    }
    return limits;
};

const formatPerms = (p: KeyInfo["permissions"]) => {
    if (!p) return "-";
    const parts: string[] = [];
    for (const [key, v] of Object.entries(p)) {
        // An empty model list blocks generation; don't show it as unrestricted.
        if (key === "models" && v?.length === 0) parts.push("models:none");
        else if (v?.length) {
            parts.push(`${key}:${v.length > 2 ? v.length : v.join("|")}`);
        }
    }
    return parts.join(" ") || "-";
};

const list = new Command("list")
    .description("List all API keys for your account")
    .option(
        "--verbose",
        "Show id, created, last_used, enabled columns (use --json for full raw data)",
    )
    .action(async (opts) => {
        const key = requireKey();

        try {
            const res = await gen<{ data: KeyInfo[] }>("/account/keys", {
                apiKey: key,
            });

            if (!Array.isArray(res.data)) {
                fail("Invalid API key list response");
            }

            if (getOutputMode() === "json") {
                printResult(res.data);
                return;
            }

            if (res.data.length === 0) {
                printInfo("No API keys found.");
                return;
            }

            const check = process.platform === "win32" ? "yes" : "✓";
            const cross = process.platform === "win32" ? "no" : "✗";
            const rows = res.data.map((k) => ({
                id: chalk.dim(k.id),
                name: k.name,
                prefix: chalk.dim(k.prefix),
                balance:
                    k.pollenBalance != null ? k.pollenBalance.toFixed(2) : "-",
                expires: k.expiresAt?.slice(0, 10) ?? "never",
                permissions: formatPerms(k.permissions),
                created: chalk.dim(k.createdAt?.slice(0, 10) ?? "-"),
                last_used: chalk.dim(k.lastRequest?.slice(0, 10) ?? "never"),
                enabled: k.enabled ? chalk.green(check) : chalk.red(cross),
            }));

            const cols = opts.verbose
                ? [
                      "id",
                      "name",
                      "prefix",
                      "balance",
                      "expires",
                      "permissions",
                      "created",
                      "last_used",
                      "enabled",
                  ]
                : ["name", "prefix", "balance", "expires", "permissions"];
            printTable(rows, cols);
        } catch (err) {
            fail("Failed to list keys", err);
        }
    });

const info = new Command("info")
    .description(
        "Show details about the currently authenticated key (no args). To inspect another key by id, use `polli keys list --json`.",
    )
    .action(async () => {
        const key = requireKey();

        try {
            const keyInfo = await gen<SingleKeyInfo>("/account/key", {
                apiKey: key,
            });

            printResult({
                valid: keyInfo.valid,
                type: keyInfo.type,
                name: keyInfo.name ?? "-",
                expires: keyInfo.expiresAt ?? "never",
                budget: keyInfo.pollenBudget ?? "unlimited",
                quest_pollen_only: keyInfo.questPollenOnly ?? false,
                // An empty model list blocks generation (as in `keys list`).
                model_restrictions: !keyInfo.permissions?.models
                    ? "none (all models)"
                    : keyInfo.permissions.models.join(", ") || "no models",
                account_permissions:
                    keyInfo.permissions?.account?.join(", ") || "none",
            });
        } catch (err) {
            fail("Failed to fetch key info", err);
        }
    });

const create = addKeyLimitOptions(
    new Command("create")
        .description(
            "Create a new API key. Use --type publishable to create an app key.",
        )
        .requiredOption("--name <name>", "Key name")
        .option(
            "--type <type>",
            "Key type: secret or publishable app key",
            "secret",
        ),
)
    .option("--quest-pollen-only", QUEST_ONLY_HELP)
    .option(
        "--redirect-uri <uri...>",
        "Allowed BYOP redirect URI(s) for publishable app keys",
    )
    .option("--earnings", "Enable developer earnings for publishable app keys")
    .option(
        "--permissions <perms...>",
        'Account permissions (e.g. profile usage). "keys" lets the new key create keys.',
    )
    .addHelpText(
        "after",
        `
Examples:
  polli keys create --name my-bot --type secret
  polli keys create --name my-app --type publishable --redirect-uri https://myapp.com/callback
  polli keys create --name my-app --type publishable --redirect-uri https://myapp.com/callback --earnings
`,
    )
    .action(async (opts) => {
        const key = requireKey();

        try {
            const body: Record<string, unknown> = {
                name: opts.name,
                type: opts.type,
            };
            if (opts.redirectUri && opts.type !== "publishable") {
                fail("--redirect-uri requires --type publishable");
            }
            if (opts.earnings === true && opts.type !== "publishable") {
                fail("--earnings requires --type publishable");
            }
            Object.assign(body, keyLimits(opts));
            if (opts.permissions) body.accountPermissions = opts.permissions;
            if (opts.questPollenOnly === true) body.questPollenOnly = true;
            if (opts.redirectUri) body.redirectUris = opts.redirectUri;
            if (opts.earnings === true) body.earningsEnabled = true;

            const created = await gen<CreateKeyResponse>("/account/keys", {
                apiKey: key,
                method: "POST",
                body,
            });

            if (getOutputMode() === "human") {
                printSuccess(`Key created: ${created.name}`);
                if (created.questPollenOnly) printInfo(QUEST_ONLY_HELP);
                printInfo("Save this key — it won't be shown again:\n");
                process.stdout.write(`  ${created.key}\n\n`);
            }

            // The server gives a key the expiry of the key that created it, so an
            // app key made from a `polli auth login` session dies with that login.
            if (created.expiresAt && opts.expiresIn === undefined) {
                printWarn(
                    `This key expires ${created.expiresAt.slice(0, 10)}, like the key that created it. For a long-lived app key, create it at ${ENTER_URL}/keys.`,
                );
            }

            printResult({
                id: created.id,
                key: created.key,
                name: created.name,
                type: created.type,
                prefix: created.prefix,
                expires: created.expiresAt ?? "never",
                permissions:
                    getOutputMode() === "human" && created.permissions
                        ? formatPerms(created.permissions)
                        : created.permissions,
                budget: created.pollenBudget ?? "unlimited",
                redirectUris: created.metadata?.redirectUris,
                earnings: created.metadata?.earningsEnabled,
            });
        } catch (err) {
            fail("Failed to create key", err);
        }
    });

const update = addKeyLimitOptions(
    new Command("update")
        .description(
            "Change an API key's name, budget, expiry, models or permissions. Options left out stay unchanged.",
        )
        .argument("<id>", "Key ID to update (see `polli keys list`)")
        .option("--name <name>", "New key name")
        .option("--description <text>", "Note shown with the key"),
)
    .option("--no-budget", "Remove the budget cap")
    .option("--no-expiry", "Make the key never expire")
    .option(
        "--all-models",
        "Remove the model restriction and allow every model this key can otherwise access",
    )
    .option("--no-models", "Allow no models, so the key can't generate")
    .option(
        "--permissions <perms...>",
        'Account permissions (e.g. profile usage); replaces the current list. "keys" lets the key create keys.',
    )
    .option("--no-permissions", "Remove all account permissions")
    .option("--quest-pollen-only", QUEST_ONLY_HELP)
    .option("--no-quest-pollen-only", "Let the key spend paid credit again")
    .addHelpText(
        "after",
        `
Examples:
  polli keys update <id> --budget 5
  polli keys update <id> --no-budget --no-expiry
  polli keys update <id> --expires-in 86400 --name nightly-bot
  polli keys update <id> --models text black-forest-labs/flux.1-schnell
  polli keys update <id> --all-models
`,
    )
    .action(async (id, opts) => {
        if (opts.models !== undefined && opts.allModels) {
            fail("--all-models conflicts with --models or --no-models");
        }
        if (opts.expiresIn !== undefined && opts.expiry === false) {
            fail("Pass only one of --expires-in or --no-expiry");
        }
        const { expiresIn, ...limits } = keyLimits(opts);
        // Fields left undefined are dropped from the JSON body, so they stay unchanged.
        const body: Record<string, unknown> = {
            ...limits,
            name: opts.name,
            description: opts.description,
            questPollenOnly: opts.questPollenOnly,
            accountPermissions:
                opts.permissions === false ? null : opts.permissions,
        };
        if (opts.allModels) body.allowedModels = null;
        // On update the API takes an expiry date (4-digit year), not a duration.
        // Whole seconds, as stored, so an unchanged expiry doesn't count as extended.
        if (expiresIn) {
            const expiresAt = new Date(
                (Math.floor(Date.now() / 1000) + expiresIn) * 1000,
            );
            if (!(expiresAt.getUTCFullYear() <= 9999)) {
                fail("--expires-in is too far in the future");
            }
            body.expiresAt = expiresAt.toISOString();
        }
        if (opts.expiry === false) body.expiresAt = null;
        if (Object.values(body).every((value) => value === undefined)) {
            fail("Pass at least one option to change (see --help)");
        }
        const key = requireKey();

        try {
            const updated = await gen<KeyInfo>(`/account/keys/${id}`, {
                apiKey: key,
                method: "PATCH",
                body,
            });

            printSuccess(`Key ${id} updated.`);
            if (opts.questPollenOnly) printInfo(QUEST_ONLY_HELP);
            printResult({
                id: updated.id,
                name: updated.name,
                expires: updated.expiresAt ?? "never",
                budget: updated.pollenBalance ?? "unlimited",
                quest_pollen_only: updated.questPollenOnly,
                permissions:
                    getOutputMode() === "human" && updated.permissions
                        ? formatPerms(updated.permissions)
                        : updated.permissions,
            });
        } catch (err) {
            fail("Failed to update key", err);
        }
    });

const revoke = new Command("revoke")
    .description("Revoke an API key by ID")
    .argument("<id>", "Key ID to revoke")
    .action(async (id) => {
        const key = requireKey();

        try {
            await gen<{ success: boolean }>(`/account/keys/${id}`, {
                apiKey: key,
                method: "DELETE",
            });

            printSuccess(`Key ${id} revoked.`);
            if (getOutputMode() === "json") printResult({ id });
        } catch (err) {
            fail("Failed to revoke key", err);
        }
    });

export const keysCommand = new Command("keys")
    .description("Manage API keys (create, list, update, revoke)")
    .addCommand(list)
    .addCommand(info)
    .addCommand(create)
    .addCommand(update)
    .addCommand(revoke);
