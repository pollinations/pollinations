import { hasAccountPermission } from "@shared/auth/account-permissions.ts";
import type { AuthenticatedApiKey } from "@shared/auth/api-key.ts";
import { isPrepaidKey } from "@shared/auth/api-key-metadata.ts";
import type { UserBalance } from "@shared/billing/balance.ts";
import { canCoverEstimatedCharge } from "@shared/billing/bucket-selection.ts";
import { MARKUP_PCT } from "@shared/billing/markup.ts";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import { UNPAID_REQUESTS_AT_ONCE } from "@shared/billing/wallet-holds.ts";
import { fixLink, type RefusalContext } from "@shared/http/fix-link.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";

/** The app to return to after a fix: the key's app, else the page that sent the request. */
export function appOrigin(
    apiKey: Pick<AuthenticatedApiKey, "metadata"> | undefined,
    referer: string | undefined,
): string | undefined {
    const stored = apiKey?.metadata?.redirectOrigin;
    if (typeof stored === "string") return stored;
    if (!referer) return undefined;
    try {
        return new URL(referer).origin;
    } catch {
        return undefined;
    }
}

const preciseDollars = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 4,
    maximumFractionDigits: POLLEN_BILLING_PRECISION,
});

/** Match the ledger precision when rounding would hide the gap that caused a refusal. */
function usd(amount: number, ...compared: number[]): string {
    const value = Math.max(0, amount);
    const rounded = value.toFixed(4);
    if (
        value > 0 &&
        compared.some(
            (other) =>
                other > 0 && other !== value && other.toFixed(4) === rounded,
        )
    ) {
        return value < 10 ** -POLLEN_BILLING_PRECISION
            ? "less than $0.00000001"
            : preciseDollars.format(value);
    }
    return value > 0 && Number(rounded) === 0
        ? "less than $0.0001"
        : `$${rounded}`;
}

export const EMPTY_BALANCE_SECONDS = 30;
const X402_DOCS_URL = "https://gen.pollinations.ai/docs/tag/x402-prepaid-keys";

function keyBudgetLink(c: RefusalContext): string {
    return fixLink(c, "/edit-key", {
        id: c.var.auth?.apiKey?.id,
        ref: "agent_key_budget",
    });
}

type FundsOptions = {
    cooldown?: BalanceVariables["balance"]["cooldown"];
    paidOnly?: boolean;
    reservesFunds?: boolean;
    free?: boolean;
    realtimeMedian?: boolean;
};

/** "$0.0123", or "about $0.0123" when rounding hides digits. */
function amountOf(cost: number, ...compared: number[]): string {
    const price = usd(cost, ...compared);
    return price === `$${cost.toFixed(4)}` && Number(cost.toFixed(4)) !== cost
        ? `about ${price}`
        : price;
}

/** What the request needs, said the same way by every refusal. */
function needs(
    c: RefusalContext,
    cost: number,
    { realtimeMedian = false }: FundsOptions,
    ...compared: number[]
): string {
    const amount = amountOf(cost, ...compared);
    if (!realtimeMedian) return `This request needs ${amount} available.`;
    const markup = c.var.auth?.apiKey?.byopMarkupApplies
        ? ` plus ${MARKUP_PCT * 100}% app markup`
        : "";
    return `Opening a session needs ${amount} (7-day model median${markup}).`;
}

/** The key's budget cannot cover the request. Topping up the account cannot raise it. */
function keyBudgetRefusal(
    c: RefusalContext,
    cost: number,
    budget: number,
    options: FundsOptions,
    running = false,
): PaymentRequiredError {
    // A prepaid key's budget can't be raised; its buyer buys a new key.
    const prepaid = isPrepaidKey(c.var.auth?.apiKey);
    const url = prepaid ? fixLink(c, "/api/x402/keys", {}) : keyBudgetLink(c);
    return new PaymentRequiredError(
        "KEY_BUDGET_EXHAUSTED",
        (link, isApiResponse) => {
            const raise = prepaid
                ? `${link("Buy a new prepaid key", url)}, see ${X402_DOCS_URL}`
                : link("Raise the key budget", url);
            if (options.free)
                return `Free requests need a key budget of zero or more. ${raise}.`;
            const left =
                budget < 0
                    ? "This key is over budget."
                    : isApiResponse
                      ? `This key has ${usd(budget, cost)} left.`
                      : "This key has too little budget left.";
            const busy = running
                ? " Your other requests in progress on this key are using the rest of its budget."
                : "";
            if (cost <= 0)
                return `${budget < 0 ? left : "This key has no budget left."}${busy} ${raise}.`;
            const shown = isApiResponse ? [budget] : [];
            return `${left} ${needs(c, cost, options, ...shown)}${busy} ${raise}.`;
        },
        url,
    );
}

/**
 * The key could not set aside what its wallet hold did. `left` is what the
 * key has after other running requests; they are named when they hold any.
 */
export function keyReservationFailed(
    c: RefusalContext,
    needed: number,
    key: { budget: number; left: number } | undefined,
): PaymentRequiredError {
    const left = key?.left ?? c.var.auth?.apiKey?.pollenBalance ?? 0;
    return keyBudgetRefusal(
        c,
        needed,
        left,
        {},
        key ? key.left < key.budget : true,
    );
}

/** Check the key first. Topping up the account cannot raise its spending limit. */
export async function requireFunds(
    c: RefusalContext,
    cost: number,
    loadBalance: () => Promise<UserBalance>,
    options: FundsOptions = {},
): Promise<UserBalance> {
    const budget = c.var.auth?.apiKey?.pollenBalance;
    if (
        typeof budget === "number" &&
        (budget < Math.max(0, cost) || (budget <= 0 && !options.free))
    )
        throw keyBudgetRefusal(c, cost, budget, options);

    const remaining = await options.cooldown?.remaining(
        options.paidOnly ?? false,
    );
    if (remaining) throw balanceRefusal(c, cost, { remaining }, options);

    const balance = await loadBalance();
    const spendable = c.var.auth?.apiKey?.questPollenOnly
        ? { ...balance, packBalance: 0 }
        : balance;
    if (canCoverEstimatedCharge(spendable, cost, options)) return balance;
    const refusal = balanceRefusal(c, cost, balance, options);
    if (refusal.retryAfter) options.cooldown?.start(balance);
    throw refusal;
}

/**
 * The account's balance cannot cover the request. `running` when it could,
 * but requests already running hold the rest.
 */
function balanceRefusal(
    c: RefusalContext,
    cost: number,
    balance: UserBalance | { remaining: number },
    options: FundsOptions,
    running = false,
): PaymentRequiredError {
    const { paidOnly = false, free = false } = options;
    const apiKey = c.var.auth?.apiKey;
    const questOnly = apiKey?.questPollenOnly ?? false;
    const canViewAccount = hasAccountPermission(apiKey, "usage");
    const allowPaidUrl = fixLink(c, "/edit-key", {
        id: apiKey?.id,
        ref: "agent_quest_pollen_only",
    });
    const paidOnlyModel = "This model uses the paid balance only.";
    const topUp = fixLink(c, "/top-up", { ref: "agent_low_balance_topup" });
    if ("remaining" in balance) {
        const url = questOnly ? allowPaidUrl : topUp;
        const reason = paidOnly
            ? paidOnlyModel
            : "An earlier request found no eligible balance.";
        return new PaymentRequiredError(
            questOnly ? "QUEST_POLLEN_ONLY" : "INSUFFICIENT_BALANCE",
            (link) => {
                const fix = questOnly
                    ? `This key only spends Quest balance. ${link("Allow paid balance", url)} for this key.`
                    : `If needed, ${link("top up", url)}.`;
                return `${reason} Retry in ${balance.remaining}s. ${fix}`;
            },
            url,
            paidOnly,
            402,
            balance.remaining,
        );
    }
    if (balance.questPollenRestricted && !running) {
        const url = fixLink(c, "/top-up", { ref: "quest_pollen_restricted" });
        return new PaymentRequiredError(
            "QUEST_POLLEN_RESTRICTED",
            (link) => {
                const unlock = link("Top up", url);
                const support = link(
                    "contact support",
                    "mailto:hello@pollinations.ai",
                );
                const model = paidOnly ? ` ${paidOnlyModel}` : "";
                const edit = questOnly
                    ? ` ${link("Allow paid balance", allowPaidUrl)} for this key to use paid funds.`
                    : "";
                return `We couldn't verify this account. Its Quest balance is locked. ${unlock} to unlock it, or ${support}.${model}${edit}`;
            },
            url,
            true,
        );
    }

    const quests = fixLink(c, "/quests", {
        ref: questOnly
            ? "agent_quest_pollen_only_quests"
            : "agent_low_balance_quests",
    });
    const { tierBalance, packBalance } = balance;
    const retryAfter =
        !running && packBalance <= 0 && (paidOnly || tierBalance <= 0)
            ? EMPTY_BALANCE_SECONDS
            : undefined;
    const busy =
        "Your other requests in progress are using the rest of your balance. Wait for them to finish, or send fewer at once.";
    if (questOnly) {
        return new PaymentRequiredError(
            "QUEST_POLLEN_ONLY",
            (link, isApiResponse) => {
                if (paidOnly)
                    return `${paidOnlyModel} This key only spends Quest balance. ${link("Allow paid balance", allowPaidUrl)} for this key.`;
                const fix = `${link("Complete a Quest", quests)} or ${link("allow paid balance", allowPaidUrl)} for this key.`;
                if (free)
                    return `Free requests need a positive Quest balance. ${fix}`;
                if (cost <= 0)
                    return `Your Quest balance is empty, and this key only spends Quest balance. ${fix}`;
                const showBalances = isApiResponse && canViewAccount;
                const reason = running
                    ? ` ${busy}`
                    : showBalances
                      ? ` The Quest balance has ${usd(tierBalance, cost)}.`
                      : "";
                const shown = showBalances ? [tierBalance] : [];
                return `This key only spends Quest balance. ${needs(c, cost, options, ...shown)}${reason} ${fix}`;
            },
            allowPaidUrl,
            paidOnly,
            402,
            retryAfter,
        );
    }

    return new PaymentRequiredError(
        "INSUFFICIENT_BALANCE",
        (link, isApiResponse) => {
            const showBalances = isApiResponse && canViewAccount;
            if (paidOnly) {
                const fix = `${link("Top up", topUp)}.`;
                if (free)
                    return `Free requests need a positive paid balance. ${fix}`;
                if (cost <= 0)
                    return `Your paid balance is empty, and this model uses the paid balance only. ${fix}`;
                const reason = running
                    ? ` ${busy}`
                    : showBalances
                      ? ` You have ${usd(packBalance, cost)}.`
                      : " That is more than your paid balance.";
                const shown = showBalances ? [packBalance] : [];
                return `${paidOnlyModel} ${needs(c, cost, options, ...shown)}${reason} ${fix}`;
            }
            const fix = `${link("Complete a Quest", quests)} or ${link("top up", topUp)}.`;
            if (free)
                return `Free requests need a positive Quest or paid balance. ${fix}`;
            if (cost <= 0) return `Your balance is empty. ${fix}`;
            const reason = running
                ? ` ${busy}`
                : showBalances
                  ? ` One balance must cover it: you have ${usd(tierBalance, cost)} in Quest balance and ${usd(packBalance, cost)} in paid balance.`
                  : isApiResponse
                    ? " One balance must cover it."
                    : " That is more than your balance.";
            const shown = showBalances ? [tierBalance, packBalance] : [];
            return `${needs(c, cost, options, ...shown)}${reason} ${fix}`;
        },
        topUp,
        paidOnly,
        402,
        retryAfter,
    );
}

/** Explain why the failed provider could not be replaced by a paid backup. */
export function paidFallbackRefusal(
    c: RefusalContext,
    questFunded: boolean,
): PaymentRequiredError {
    const apiKey = c.var.auth?.apiKey;
    const reason = questFunded
        ? "This model's backup route needs paid credit. The shared daily Quest budget cannot cover this backup right now."
        : "Realtime backups always require paid credit.";
    const intro = `${reason} The backup charges your paid balance at the requested model's price.`;
    if (apiKey?.questPollenOnly) {
        const url = fixLink(c, "/edit-key", {
            id: apiKey.id,
            ref: "paid_fallback",
        });
        return new PaymentRequiredError(
            "QUEST_POLLEN_ONLY",
            (link) =>
                `${intro} This key only uses Quest balance. ${link("Allow paid credit", url)} for this key to use the backup.`,
            url,
            true,
        );
    }
    const url = fixLink(c, "/top-up", { ref: "paid_fallback" });
    return new PaymentRequiredError(
        "INSUFFICIENT_BALANCE",
        (link) => `${intro} ${link("Top up", url)} to use the backup.`,
        url,
        true,
    );
}

/**
 * The attempt's cost could not be set aside: the balance is too low, or
 * requests already running hold the rest of it.
 */
export function walletHoldRefused(
    c: RefusalContext,
    {
        needed,
        paidOnly,
        balance,
    }: {
        needed: number;
        paidOnly: boolean;
        balance: Pick<UserBalance, "tierBalance" | "packBalance">;
    },
): PaymentRequiredError {
    const spendable = c.var.auth?.apiKey?.questPollenOnly
        ? { ...balance, packBalance: 0 }
        : balance;
    const running = canCoverEstimatedCharge(spendable, needed, {
        paidOnly,
        reservesFunds: true,
    });
    return balanceRefusal(c, needed, balance, { paidOnly }, running);
}

/** An account that has never bought a pack already runs its limit of requests. */
export function requestLimitReached(c: RefusalContext): PaymentRequiredError {
    const topUp = fixLink(c, "/top-up", { ref: "agent_concurrency_limit" });
    return new PaymentRequiredError(
        "CONCURRENCY_LIMIT",
        (link) =>
            `This account is at its limit of ${UNPAID_REQUESTS_AT_ONCE} concurrent paid requests. Wait for one to finish, or ${link("buy a credit pack ($2 or more)", topUp)} to remove this limit for good.`,
        topUp,
        true,
        429,
        2,
    );
}
