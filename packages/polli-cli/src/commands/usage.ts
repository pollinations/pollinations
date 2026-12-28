import chalk from "chalk";
import { Command } from "commander";
import { gen, genText, requireKey } from "../lib/api.js";
import { setKeyOverride } from "../lib/config.js";
import { numberOption } from "../lib/number-option.js";
import {
    ExitSignal,
    fail,
    formatDollars,
    getOutputMode,
    printError,
    printResult,
    printTable,
} from "../lib/output.js";

interface UsageRecord {
    timestamp: string;
    type: string;
    model: string;
    api_key: string | null;
    api_key_id: string | null;
    input_text_tokens?: number | null;
    input_cached_tokens?: number | null;
    input_cache_write_tokens?: number | null;
    input_audio_tokens?: number | null;
    input_image_tokens?: number | null;
    input_video_tokens?: number | null;
    output_text_tokens?: number | null;
    output_reasoning_tokens?: number | null;
    output_audio_tokens?: number | null;
    output_image_tokens?: number | null;
    cost_usd: number;
    meter_source: string;
}

interface UsageResponse {
    usage: UsageRecord[];
    count: number;
}

interface DailyUsageRecord {
    date: string;
    model: string;
    api_key: string | null;
    api_key_id: string | null;
    meter_source: string;
    requests: number;
    cost_usd: number;
}

interface DailyUsageResponse {
    usage: DailyUsageRecord[];
    count: number;
}

interface BalanceResponse {
    balance: number;
    accountBalance?: { total: number; tier?: number; paid?: number };
}

/** Minimal shape of a key as returned by /account/keys. */
export interface UsageKeyInfo {
    id: string;
    name: string | null;
}

// better-auth mints API key ids as 32-char alphanumerics; anything else is a
// key name. Ids pass through without a /account/keys lookup, so keys scoped
// to just `account:usage` can still filter by id.
const KEY_ID_RE = /^[a-zA-Z0-9]{32}$/;

export const isKeyId = (value: string): boolean => KEY_ID_RE.test(value);

/**
 * Resolve --key values (names or ids) to key ids. Names resolve against the
 * account's key list; ids pass through. Unknown values fail with near matches
 * so a typo never reads as a silent empty table.
 */
export function resolveKeyIds(
    keys: UsageKeyInfo[],
    requested: string[],
): string[] {
    return requested.map((want) => {
        const byId = keys.find((k) => k.id === want);
        if (byId) return byId.id;
        const matches = keys.filter((k) => k.name === want);
        if (matches.length > 1) {
            throw new Error(
                `Multiple keys named "${want}". Use --key with an id from polli keys list --verbose.`,
            );
        }
        if (matches.length === 1) return matches[0].id;
        const needle = want.toLowerCase();
        const near = keys
            .filter((k) => k.name?.toLowerCase().includes(needle))
            .map((k) => k.name);
        const list =
            near.length > 0
                ? near
                : keys.map((k) => k.name).filter((n) => n != null);
        const label = near.length > 0 ? "Near matches" : "Available keys";
        throw new Error(
            `Unknown key "${want}". ${label}: ${list.join(", ") || "(none)"}`,
        );
    });
}

export function tokensIn(r: Partial<UsageRecord>): number {
    return (
        (r.input_text_tokens ?? 0) +
        (r.input_cached_tokens ?? 0) +
        (r.input_cache_write_tokens ?? 0) +
        (r.input_audio_tokens ?? 0) +
        (r.input_image_tokens ?? 0) +
        (r.input_video_tokens ?? 0)
    );
}

/** Client-side daily filters: key ids and/or model ids. */
export function filterDailyRows(
    rows: DailyUsageRecord[],
    keyIds: string[],
    models: string[],
): DailyUsageRecord[] {
    let out = rows;
    if (keyIds.length > 0) {
        out = out.filter((r) => keyIds.includes(r.api_key_id ?? ""));
    }
    if (models.length > 0) {
        out = out.filter((r) => models.includes(r.model));
    }
    return out;
}

export function tokensOut(r: Partial<UsageRecord>): number {
    return (
        (r.output_text_tokens ?? 0) +
        (r.output_reasoning_tokens ?? 0) +
        (r.output_audio_tokens ?? 0) +
        (r.output_image_tokens ?? 0)
    );
}

const collect = (value: string, previous: string[]) => previous.concat(value);

const looksLikeSecret = (value: string) =>
    value.startsWith("sk_") || value.startsWith("pk_");

export interface UsageKeyArgs {
    /** `--key` before the subcommand: the global auth override. */
    authKey: string | undefined;
    /** `--key` after the subcommand: usage key filters (names or ids). */
    filterKeys: string[];
}

/**
 * Commander recognises the global `--key` (auth override) even after the
 * subcommand name, so a local same-named option on `usage` would never
 * receive its value. Split argv by hand instead: `--key` before "usage"
 * stays the auth override, `--key` after it is a repeatable key filter.
 * A post-subcommand value that looks like a secret key (`sk_`/`pk_`) keeps
 * the historical meaning of `polli usage --key <secret>`: auth, not filter.
 */
export function splitKeyArgs(argv: string[], command = "usage"): UsageKeyArgs {
    const idx = argv.indexOf(command);
    const before = idx < 0 ? argv : argv.slice(0, idx);
    const after = idx < 0 ? [] : argv.slice(idx + 1);
    const values = (args: string[]): string[] => {
        const out: string[] = [];
        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (arg === "--key") {
                if (i + 1 < args.length) out.push(args[++i]);
            } else if (arg.startsWith("--key=")) {
                out.push(arg.slice("--key=".length));
            }
        }
        return out;
    };
    const authParts = values(before);
    let authKey = authParts.at(-1);
    const filterKeys: string[] = [];
    for (const value of values(after)) {
        if (authKey === undefined && looksLikeSecret(value)) {
            authKey = value;
        } else {
            filterKeys.push(value);
        }
    }
    return { authKey, filterKeys };
}

export const usageCommand = new Command("usage")
    .description("Show balance (default), usage history, or daily summary")
    .option("--limit <n>", "Number of records", "20")
    .option("--history", "Show individual request history")
    .option("--daily", "Show daily summary instead of individual requests")
    .option(
        "--model <id>",
        "Filter by model id (repeatable)",
        collect,
        [] as string[],
    )
    .option("--days <n>", "Rolling window in days (--daily defaults to 7)")
    .option("--csv", "Print the raw CSV export")
    .addHelpText(
        "after",
        chalk.dim(
            '\nKey filter:\n  --key <name-or-id>   Filter by API key name or id (repeatable, resolves\n                       names via /account/keys). Placed after "usage" it filters;\n                       before "usage" it stays the global auth override.',
        ),
    )
    .action(async (opts, command: Command) => {
        // Fix up the auth override before requireKey(): commander routes a
        // post-subcommand `--key` into the global option (and the preAction
        // hook), so restore the intended auth key here.
        const { authKey, filterKeys } = splitKeyArgs(process.argv);
        setKeyOverride(authKey);
        const key = requireKey();

        const models: string[] = opts.model;

        // Filters only apply to the two views; error instead of silently
        // printing the balance.
        if (
            !opts.history &&
            !opts.daily &&
            (filterKeys.length > 0 ||
                models.length > 0 ||
                opts.days !== undefined ||
                opts.csv)
        ) {
            printError(
                "--key, --model, --days and --csv require --history or --daily",
            );
            throw new ExitSignal(1);
        }

        // The daily endpoint has no `models` param, and a raw CSV export
        // can't be filtered client-side - refuse instead of printing an
        // unfiltered export.
        if (opts.daily && opts.csv && models.length > 0) {
            printError(
                "--model can't filter the raw --daily --csv export (the endpoint has no models param)",
            );
            throw new ExitSignal(1);
        }

        // The same holds for --limit: the daily endpoint has no limit param.
        if (
            opts.daily &&
            opts.csv &&
            command.getOptionValueSource("limit") === "cli"
        ) {
            printError(
                "--limit can't trim the raw --daily --csv export (the endpoint has no limit param)",
            );
            throw new ExitSignal(1);
        }

        // Default: show balance (unless --history or --daily)
        if (!opts.history && !opts.daily) {
            try {
                const data = await gen<BalanceResponse>("/account/balance", {
                    apiKey: key,
                });
                // `balance` is a budgeted key's remaining budget, not the
                // wallet; the wallet is in `accountBalance` (needs
                // account:usage). Same rule as `polli auth status`.
                const wallet = data.accountBalance?.total;
                const keyBudget =
                    data.balance !== wallet ? data.balance : undefined;
                // Paid-only models (all video, most 3D) need the paid balance;
                // the Quest balance cannot pay for them. Show both so a funded
                // total does not read as "every model works".
                const questBalance = data.accountBalance?.tier;
                const paidBalance = data.accountBalance?.paid;
                if (getOutputMode() !== "human") {
                    printResult({
                        pollen: wallet ?? "unknown",
                        key_budget: keyBudget,
                        quest_balance: questBalance,
                        paid_balance: paidBalance,
                    });
                    return;
                }
                const colorize = (bal?: number) => {
                    if (bal === undefined) return undefined;
                    let color = chalk.green;
                    if (bal <= 0) color = chalk.red;
                    else if (bal < 1) color = chalk.yellow;
                    return color(formatDollars(bal));
                };
                printResult({
                    balance: colorize(wallet) ?? "unknown",
                    quest_balance: colorize(questBalance),
                    paid_balance: colorize(paidBalance),
                    key_budget: colorize(keyBudget),
                });
                return;
            } catch (err) {
                printError(
                    `Failed to fetch balance: ${err instanceof Error ? err.message : "unknown"}`,
                );
                throw new ExitSignal(1);
            }
        }

        // The daily endpoint's 90-day default times out on heavy accounts
        // (#16560), so --daily asks for a week unless --days is given.
        const rawDays = opts.days ?? (opts.daily ? "7" : undefined);
        const days =
            rawDays !== undefined
                ? numberOption("--days", rawDays, 1, 90, true)
                : undefined;
        const limit = opts.daily
            ? command.getOptionValueSource("limit") === "cli"
                ? numberOption("--limit", opts.limit, 1, 100_000, true)
                : undefined
            : numberOption("--limit", opts.limit, 1, 50_000, true);

        let keyIds: string[] = [];
        if (filterKeys.length > 0) {
            const ids = filterKeys.filter(isKeyId);
            const names = filterKeys.filter((v) => !isKeyId(v));
            keyIds = ids;
            if (names.length > 0) {
                try {
                    const res = await gen<{ data: UsageKeyInfo[] }>(
                        "/account/keys",
                        { apiKey: key },
                    );
                    keyIds = [...ids, ...resolveKeyIds(res.data ?? [], names)];
                } catch (err) {
                    printError(
                        err instanceof Error
                            ? err.message
                            : "Failed to resolve keys",
                    );
                    throw new ExitSignal(1);
                }
            }
        }

        const params = new URLSearchParams();
        if (days !== undefined) params.set("days", String(days));

        try {
            if (opts.daily) {
                // The daily schema has no `models` param and currently 500s
                // on `api_key_ids` (endpoint bug, reported in the PR), so
                // both filters run client-side for the JSON/table view.
                if (opts.csv) {
                    // Raw exports can't be filtered client-side - pass the
                    // filters to the server (works once the endpoint is fixed).
                    params.set("format", "csv");
                    if (keyIds.length > 0)
                        params.set("api_key_ids", keyIds.join(","));
                    const path = `/account/usage/daily?${params}`;
                    process.stdout.write(await genText(path, { apiKey: key }));
                    return;
                }
                const path = `/account/usage/daily?${params}`;
                const data = await gen<DailyUsageResponse>(path, {
                    apiKey: key,
                });
                let rows = filterDailyRows(data.usage, keyIds, models);
                // --daily prints every row unless --limit is passed (#16947).
                if (limit !== undefined) rows = rows.slice(0, limit);
                // JSON keeps the API records: numeric cost_usd, no rounding.
                if (getOutputMode() !== "human") {
                    printResult(rows);
                    return;
                }
                printTable(
                    rows.map((r) => ({
                        date: r.date,
                        key: r.api_key ?? "-",
                        model: r.model,
                        requests: r.requests,
                        cost:
                            r.cost_usd != null
                                ? `$${r.cost_usd.toFixed(4)}`
                                : "-",
                        source: r.meter_source,
                    })),
                );
                return;
            }

            if (limit !== undefined) params.set("limit", String(limit));
            if (keyIds.length > 0) params.set("api_key_ids", keyIds.join(","));
            if (models.length > 0) params.set("models", models.join(","));
            if (opts.csv) params.set("format", "csv");
            const path = `/account/usage?${params}`;
            if (opts.csv) {
                process.stdout.write(await genText(path, { apiKey: key }));
                return;
            }
            const data = await gen<UsageResponse>(path, { apiKey: key });
            if (getOutputMode() !== "human") {
                printResult(data.usage);
                return;
            }
            printTable(
                data.usage.map((r) => ({
                    time: r.timestamp,
                    type: r.type,
                    model: r.model,
                    key: r.api_key ?? "-",
                    tokens_in: tokensIn(r),
                    tokens_out: tokensOut(r),
                    cost:
                        r.cost_usd != null ? `$${r.cost_usd.toFixed(4)}` : "-",
                    source: r.meter_source,
                })),
            );
        } catch (err) {
            fail("Failed to fetch usage", err);
        }
    });
