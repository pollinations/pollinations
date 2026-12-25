import type Stripe from "stripe";
import {
    collectStripePayments,
    FRAUD_BAN_EXCLUDED_USER_ID,
    FRAUD_BAN_THRESHOLD,
    FraudCheckError,
    type FraudUser,
    scoreStripePayments,
} from "./stripe-fraud-score.ts";

type FraudQuery = { sql: string; params: string[] };
type FraudReportUser = FraudUser & {
    name: string | null;
    banned: number | null;
    ban_expires: number | null;
};
export type FraudCandidate = { id: string; name: string | null; score: number };
type QueryRunner = (
    body: FraudQuery | { batch: FraudQuery[] },
) => Promise<{ results?: unknown[] }[]>;

async function loadFraudUsers(
    query: QueryRunner,
    ids: Set<string>,
    customers: Set<string>,
) {
    const users = new Map<string, FraudReportUser>();
    // D1 permits 100 parameters per statement. Keep each lookup on one index.
    for (const [column, keys] of [
        ["id", [...ids]],
        ["stripe_customer_id", [...customers]],
    ] as const) {
        for (let i = 0; i < keys.length; i += 100) {
            const params = keys.slice(i, i + 100);
            const [page] = await query({
                sql: `SELECT id, stripe_customer_id, name, banned, ban_expires FROM user WHERE ${column} IN (${params.map(() => "?").join(",")})`,
                params,
            });
            if (!Array.isArray(page?.results))
                throw new FraudCheckError("Invalid D1 user page");
            for (const user of page.results as FraudReportUser[]) {
                if (
                    typeof user?.id !== "string" ||
                    (user.stripe_customer_id !== null &&
                        typeof user.stripe_customer_id !== "string")
                )
                    throw new FraudCheckError("Invalid D1 user identity");
                const existing = users.get(user.id);
                if (
                    existing &&
                    existing.stripe_customer_id !== user.stripe_customer_id
                )
                    throw new FraudCheckError("Inconsistent D1 user identity");
                users.set(user.id, user);
            }
        }
    }
    if (!users.size && (ids.size || customers.size))
        throw new FraudCheckError("No matching D1 users; refusing to continue");
    return [...users.values()];
}

/** Callers must explicitly enable writes. */
export async function runFraudBanCheck(
    stripe: Stripe,
    query: QueryRunner,
    {
        apply = false,
        excludedUserIds = [],
    }: { apply?: boolean; excludedUserIds?: string[] } = {},
) {
    const account = await stripe.accounts.retrieveCurrent();
    if (account.id !== "acct_1SrY3q7rcjS3l7tr")
        throw new FraudCheckError("Unexpected Stripe account");
    const payments = await collectStripePayments(stripe);
    const ids = new Set<string>();
    const customers = new Set<string>();
    for (const { customerId, metadataIds } of payments) {
        if (customerId) customers.add(customerId);
        for (const id of metadataIds) ids.add(id);
    }
    // "Top me up" payments, counted apart from people's own purchases.
    const linkPayments = payments.filter((payment) => payment.paidForOther);
    const topUpLink = {
        payments: linkPayments.length,
        flagged: linkPayments.filter(({ fraud, fd, ew }) => fraud || fd || ew)
            .length,
    };
    const users = await loadFraudUsers(query, ids, customers);
    const result = scoreStripePayments(payments, users);
    const excluded = new Set([FRAUD_BAN_EXCLUDED_USER_ID, ...excludedUserIds]);
    // Radar's own risk prediction can reach the threshold on volume alone, so a
    // ban additionally requires a dispute, a fraud report or a fraud warning.
    const candidates = users.filter(
        (user) =>
            !excluded.has(user.id) &&
            (result.scores.get(user.id) ?? 0) >= FRAUD_BAN_THRESHOLD &&
            result.confirmed.has(user.id),
    );
    // Preserve the previous report order across lookup batches.
    candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // Public Actions logs contain aggregate counts only.
    console.log(
        JSON.stringify({
            apply,
            charges: result.charges,
            unmapped: result.unmapped,
            conflicting: result.conflicting,
            candidates: candidates.length,
            topUpLink,
        }),
    );
    if (apply) {
        for (const user of candidates) {
            await query({ batch: fraudBanQueries(user.id) });
            // Retry expiry even when the ban already exists.
            for (const customer of result.customers.get(user.id) ?? []) {
                await expireOpenStripeCheckoutSessions(stripe, customer, () => {
                    console.error(
                        "Checkout expiry failed; the next run will retry.",
                    );
                });
            }
        }
    }
    return {
        candidates: candidates.length,
        applied: apply ? candidates.length : 0,
        charges: result.charges,
        unmapped: result.unmapped,
        topUpLink,
        // Private report of accounts still needing action; never printed to public logs.
        report: candidates
            .filter((user) => !isActiveBan(user))
            .map(
                (user): FraudCandidate => ({
                    id: user.id,
                    name: user.name,
                    score: result.scores.get(user.id) ?? 0,
                }),
            ),
    };
}

function isActiveBan(user: FraudReportUser) {
    return (
        user.banned === 1 &&
        (user.ban_expires === null || user.ban_expires > Date.now() / 1000)
    );
}

export function fraudBanQueries(userId: string) {
    if (userId === FRAUD_BAN_EXCLUDED_USER_ID) return [];
    return [
        "UPDATE user SET banned = 1, ban_reason = 'Payment abuse', ban_expires = NULL, auto_top_up_enabled = 0 WHERE id = ? AND (COALESCE(banned, 0) = 0 OR ban_expires <= unixepoch())",
        "UPDATE user SET auto_top_up_enabled = 0 WHERE id = ?",
        "DELETE FROM session WHERE user_id = ?",
    ].map((sql) => ({ sql, params: [userId] }));
}

/**
 * Expires every open Checkout session of a customer across all list pages.
 * Failures are logged rather than thrown because the restriction is already
 * stored and future checkout attempts remain blocked.
 */
export async function expireOpenStripeCheckoutSessions(
    stripe: Stripe,
    customerId: string,
    logError: (message: string) => void = console.error,
): Promise<void> {
    const sessions: Stripe.Checkout.Session[] = [];
    try {
        for await (const session of stripe.checkout.sessions.list({
            customer: customerId,
            status: "open",
            limit: 100,
        })) {
            sessions.push(session);
        }
    } catch {
        logError(
            `Failed to list open Stripe Checkout sessions for customer ${customerId}`,
        );
        return;
    }

    const results = await Promise.allSettled(
        sessions.map((session) => stripe.checkout.sessions.expire(session.id)),
    );
    results.forEach((result, index) => {
        if (result.status !== "rejected") return;
        logError(
            `Failed to expire Stripe Checkout session ${sessions[index]?.id} for customer ${customerId}`,
        );
    });
}
