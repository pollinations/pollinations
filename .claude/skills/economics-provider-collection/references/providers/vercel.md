# Vercel AI Gateway Connector Guide

Canonical vendor: `vercel`

## Verified — 2026-11-03

- Status: the official AI Gateway Custom Reporting API works with the existing
  production gateway key.
- Verify AI Gateway funding in the Pollinations AI team in the
  `elliot@myceli.ai` Chrome window. Historical credit snapshots do not establish
  the current balance; separate purchased credit, promotional grants, and any
  hosting-plan allowance. Record zero only after checking that exact team.
- Report dates are inclusive UTC dates. Each report query is billable, so use
  one bounded query per close and retain the response.

Primary evidence sources:

- API: `GET https://ai-gateway.vercel.sh/v1/report`.
- API balance: `GET https://ai-gateway.vercel.sh/v1/credits` returns `balance`
  and lifetime `total_used`, but no lot allocation or expiry.
- Dashboard: remaining prepaid credit, top-ups, and invoices.
- Verified billing route (2026-09-05):
  `https://vercel.com/pollinations/~/settings/billing` → AI Gateway Credit.
  Invoices: `https://vercel.com/pollinations/~/settings/invoices` → AI Gateway
  Credits invoice. Confirm the Pollinations AI team and Myceli login.
- Wise/invoice: settled top-up cash and tax.

Collection steps:

1. Query the exact closed month with `start_date`, `end_date`,
   `group_by=model`. Omit `api_key_id` for full-team coverage;
   `api_key_id=self` covers only the current key.
2. Store `total_cost`, `market_cost`, `request_count`, and token totals for each
   model as raw evidence.
3. Purchased prepaid balance funds paid usage. Classify usage as credit-funded
   only when a promotional grant is evidenced. The provider label “Credits”
   does not establish funding identity.
4. Reconcile the official report against the credit usage ledger and keep any meter difference
   visible rather than replacing the provider total with the internal estimate.
5. Save the raw response in `<collection-dir>/evidence/vercel/` and Google Drive.

Official reference:

- https://vercel.com/docs/ai-gateway/observability-and-spend/custom-reporting

Known traps:

- `total_cost` is the customer cost; `market_cost` is useful for BYOK analysis.
- The local Vercel CLI can be authenticated to an unrelated team and is not
  evidence for this account.
- A report proves usage, not remaining prepaid balance or invoice tax.
- Preserve original funding and expiry terms; inspect terms again for a new or
  changed lot or contradictory evidence. Keep Pro/seat subscriptions, metered
  infrastructure, Gateway purchases and payment fees separate.
- AI Gateway credit is separate from Pro-plan included infrastructure credit
  and Vercel Agent credit. The billing page states one-year expiry after
  purchase; derive each purchased lot's expiry from its paid invoice date.
  Processing fees and tax do not increase the credit amount.
- If the invoice page's Stripe `Download` link is blocked by Chrome, search
  the exact invoice number in the Myceli mailbox. Vercel's receipt email can
  include the original invoice and receipt PDFs as separate attachments;
  verify both against the team invoice page and archive them by issue date.
- Record auto-reload status, threshold, and target without changing them.
  A credit balance is not necessarily a promotional grant.
- Verify recurring Pro and seat charges in the upcoming invoice. Keep the
  subscription forecast separate from Gateway usage and metered infrastructure.
- Inspect the usage CSV's actual interval even after selecting exact UTC dates:
  daily buckets can extend the export into an adjacent local day. Subscription
  allocations in that export are not additional expenses or replacements for
  the original billing-cycle invoice.
