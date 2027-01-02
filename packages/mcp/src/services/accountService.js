import { z } from "zod";
import { requireApiKey } from "../utils/authUtils.js";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    fetchJsonWithAuth,
} from "../utils/coreUtils.js";

// Permissions are enforced by the API: the read tools need `account:usage`, the
// key tools `account:keys`, the site tools `account:machines`. Its error
// message is returned unchanged.
async function callAccount(
    path,
    context,
    { method = "GET", params, body } = {},
) {
    requireApiKey(context);
    const data = await fetchJsonWithAuth(
        buildUrl(path, params),
        body
            ? {
                  method,
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(body),
              }
            : { method },
        context,
    );
    return createMCPResponse([createTextContent(data, true)]);
}

async function getBalance(_params, context) {
    requireApiKey(context);
    const data = await fetchJsonWithAuth(
        buildUrl("/account/balance"),
        {},
        context,
    );
    return createMCPResponse([
        createTextContent(
            {
                pollen: data.balance,
                accountBalance: data.accountBalance,
                note: "Balance in US dollars for the authenticated key. Key-scoped when the key has its own budget, otherwise account-wide.",
            },
            true,
        ),
    ]);
}

const getUsage = (
    {
        daily,
        days,
        limit,
        model,
        key,
        before,
        before_event_id,
        granularity,
        period,
        timezone,
    },
    context,
) =>
    callAccount(daily ? "/account/usage/daily" : "/account/usage", context, {
        params: daily
            ? {
                  days,
                  granularity,
                  period,
                  timezone,
                  api_key_ids: key?.join(","),
              }
            : {
                  days,
                  limit,
                  granularity,
                  period,
                  timezone,
                  before,
                  before_event_id,
                  models: model?.join(","),
                  api_key_ids: key?.join(","),
              },
    });

const getEarnings = ({ days, granularity, period, timezone }, context) =>
    callAccount("/account/earnings", context, {
        params: { days, granularity, period, timezone },
    });

const listQuests = (_params, context) =>
    callAccount("/account/quests", context);

const getProfile = (_params, context) =>
    callAccount("/account/profile", context);

const listKeys = (_params, context) => callAccount("/account/keys", context);

const createKey = (
    {
        name,
        type,
        expiresIn,
        models,
        budget,
        permissions,
        questPollenOnly,
        redirectUri,
        earnings,
    },
    context,
) =>
    callAccount("/account/keys", context, {
        method: "POST",
        body: {
            name,
            type,
            expiresIn,
            allowedModels: models,
            pollenBudget: budget,
            accountPermissions: permissions,
            questPollenOnly,
            redirectUris: redirectUri,
            earningsEnabled: earnings,
        },
    });

const revokeKey = ({ id }, context) =>
    callAccount(`/account/keys/${encodeURIComponent(id)}`, context, {
        method: "DELETE",
    });

const sitePath = (name) => `/account/sites/${encodeURIComponent(name)}`;

const listSites = (_params, context) => callAccount("/account/sites", context);

const deploySite = ({ name, files }, context) =>
    callAccount(sitePath(name), context, { method: "PUT", body: { files } });

const deleteSite = ({ name }, context) =>
    callAccount(sitePath(name), context, { method: "DELETE" });

const siteName = z
    .string()
    .describe(
        "Site name: 3-32 lowercase letters, digits and hyphens, starting with a letter",
    );

const calendarWindowSchema = {
    granularity: z
        .enum(["day", "week", "month"])
        .optional()
        .describe(
            "Size of the calendar period; needs period. day returns hourly rows in daily usage and earnings",
        ),
    period: z
        .string()
        .optional()
        .describe(
            "Exact calendar period; needs granularity. YYYY-MM-DD for day, YYYY-WNN for week, YYYY-MM for month",
        ),
    timezone: z.string().optional().describe("IANA time zone; default UTC"),
};

export const accountTools = [
    [
        "getBalance",
        "Get the current balance for the authenticated API key. " +
            "A key with its own budget sees that budget and needs no extra permission; " +
            "otherwise this requires 'account:usage' and returns the account-wide balance.",
        {},
        getBalance,
    ],
    [
        "getUsage",
        "List recent requests with model, tokens, and cost (like `polli usage --history`), " +
            "or set daily=true for a per-day summary (`polli usage --daily`). " +
            "A call to an agent is listed under the models the agent called, not under the agent. " +
            "Requires 'account:usage' permission.",
        {
            ...calendarWindowSchema,
            daily: z
                .boolean()
                .optional()
                .describe("Daily summary by date, key, and model"),
            days: z
                .number()
                .int()
                .min(1)
                .max(90)
                .optional()
                .describe("Rolling window in days, max 90"),
            limit: z
                .number()
                .int()
                .min(1)
                .default(20)
                .describe("Number of requests to return (history only)"),
            before: z
                .string()
                .optional()
                .describe("Last history timestamp, as returned by the API"),
            before_event_id: z
                .string()
                .optional()
                .describe(
                    "Last cursor_event_id; use with before for stable pagination",
                ),
            model: z
                .array(z.string())
                .optional()
                .describe("Only these model ids (history only)"),
            key: z
                .array(z.string())
                .optional()
                .describe("Only these API key ids, from listKeys"),
        },
        getUsage,
    ],
    [
        "getEarnings",
        "Show developer earnings from apps using Pollinations Pay and community models, per day and per entity " +
            "(`polli earnings`). Requires 'account:usage' permission.",
        {
            ...calendarWindowSchema,
            days: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe("Rolling window in days"),
        },
        getEarnings,
    ],
    [
        "listQuests",
        "List quests with their reward and claim state (`polli quests`). " +
            "Requires 'account:usage' permission.",
        {},
        listQuests,
    ],
    [
        "getProfile",
        "Get the account profile: linked GitHub username, profile image, and community model access. " +
            "Name and email are included only when the key has 'account:profile' permission.",
        {},
        getProfile,
    ],
    [
        "listKeys",
        "List the account's API keys with permissions, budget, and expiry (`polli keys list`). " +
            "Requires 'account:keys' permission.",
        {},
        listKeys,
    ],
    [
        "createKey",
        "Create an API key (`polli keys create`). The full key is returned once; show it to the user and never store it. " +
            "Use type=publishable with redirectUri for a Pollinations Pay App Key. Requires 'account:keys' permission.",
        {
            name: z.string().describe("Key name"),
            type: z
                .enum(["secret", "publishable"])
                .optional()
                .describe("Key type, default secret"),
            expiresIn: z
                .number()
                .int()
                .positive()
                .optional()
                .describe("Expiry in seconds from now"),
            models: z
                .array(z.string())
                .optional()
                .describe(
                    "Restrict the key to these model categories (text, image, video, audio, 3d, embedding, realtime, decision, safety) or model IDs; a model ID allows only that model",
                ),
            budget: z
                .number()
                .min(0)
                .optional()
                .describe("Budget cap in US dollars for a secret key"),
            permissions: z
                .array(z.string())
                .optional()
                .describe(
                    'Account permissions, e.g. ["profile", "usage"]; "keys" lets the new key create keys',
                ),
            questPollenOnly: z
                .boolean()
                .optional()
                .describe(
                    "Never spend the paid balance; requests stop when the Quest balance runs out",
                ),
            redirectUri: z
                .array(z.string())
                .optional()
                .describe("Allowed redirect URIs for App Keys"),
            earnings: z
                .boolean()
                .optional()
                .describe("Enable developer earnings (publishable keys)"),
        },
        createKey,
    ],
    [
        "revokeKey",
        "Revoke an API key by id (`polli keys revoke`). Get ids from listKeys; the key making the request cannot be revoked. " +
            "Requires 'account:keys' permission.",
        { id: z.string().describe("Key id from listKeys") },
        revokeKey,
    ],
    [
        "listSites",
        "List the account's static sites at https://<name>.pollinations.app and the site limits (`polli sites list`). " +
            "Requires 'account:machines' permission.",
        {},
        listSites,
    ],
    [
        "deploySite",
        "Publish a static site at https://<name>.pollinations.app, replacing what was there (`polli sites deploy`). " +
            "Send every file inline; index.html is required. The REST API accepts up to 5 MB inline, but the MCP transport caps the request body at 4 MiB, so use `polli sites deploy` or the site upload API for larger sites. The first deploy claims the name. " +
            "Requires 'account:machines' permission.",
        {
            name: siteName,
            files: z
                .array(
                    z.object({
                        file: z
                            .string()
                            .describe("Path, e.g. index.html or assets/app.js"),
                        data: z.string().describe("File content"),
                        encoding: z
                            .enum(["utf-8", "base64"])
                            .optional()
                            .describe(
                                "utf-8 (default) for text, base64 for images and other binary files",
                            ),
                    }),
                )
                .min(1),
        },
        deploySite,
    ],
    [
        "deleteSite",
        "Take a site offline and free its name (`polli sites delete`). Requires 'account:machines' permission.",
        { name: siteName },
        deleteSite,
    ],
];
