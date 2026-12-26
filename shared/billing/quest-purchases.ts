// Used by both the domain sweep and refund handler, correlated on user.id.
// The paid-status index would scan all paid invoices for each candidate.
export const PURCHASED_SQL = `EXISTS (
        SELECT 1 FROM stripe_checkout_credits p
        WHERE p.user_id = user.id AND p.refund_id IS NULL
    )
    OR EXISTS (SELECT 1 FROM stripe_auto_top_up_attempt p INDEXED BY idx_stripe_auto_top_up_attempt_user_id WHERE p.user_id = user.id AND p.status = 'paid')
    OR EXISTS (SELECT 1 FROM polar_checkout_credits p WHERE p.user_id = user.id)`;
