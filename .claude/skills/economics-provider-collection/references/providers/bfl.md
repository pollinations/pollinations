# Black Forest Labs Connector Guide

Canonical vendor: `bfl`. Covers direct Black Forest Labs billing. Attribute
gateway charges to the serving gateway, including OpenRouter fallback charges.

## Sources

- [Credits API](https://docs.bfl.ml/api-reference/get-the-users-credits)
  · `GET https://api.bfl.ai/v1/credits` with `x-key` from an existing authorized
  `BFL_API_KEY`. Load the key from its secure location without printing it or
  putting it in a command argument. One credit is $0.01 USD.
- [BFL dashboard](https://dashboard.bfl.ai/) · Confirm the organization and
  project. Use **API → Usage** for request counts and consumption by endpoint,
  and **API → Credits → Purchase History** for funding and invoices.
- [FLUX 3.1 request and cost fields](https://docs.bfl.ml/api-reference/utility/generate-an-image-with-flux-3-1.md)
  and [BFL launch pricing](https://docs.bfl.ml/release-notes) · The direct
  Fast route is `POST /v1/flux-3.1-image` with `mode: "fast"`. The dashboard
  labels it `flux-3-1-image-fast`.

## Collect and reconcile

1. Record the account and project, period, checked time, currency and reported
   balances. The API balance is organization-wide. BFL shares prepaid credits
   across projects and reports usage by project. The balance alone cannot
   establish cash-funded spend, promotional credits or period usage.
2. Collect the closed period's project usage and invoice or top-up receipts
   and archive them through the parent workflow. Keep funding separate from
   usage. Track any missing date range, project, currency or funding split
   as a gap. Record the dashboard's reporting delay and rounding.
3. Reconcile direct usage against Pollen rows with serving provider `bfl`. Use
   the cost reported for each successful request, preferring settled credits
   when returned. Some observed polling responses omitted settled cost. For
   those, reconcile submission credits to the dashboard's request count and
   total. Do not sum unsuccessful attempts or count a project balance and
   organization balance as separate balances.
4. On December 3, 2026, BFL reported 9.75 credits for five completed Fast calls.
   The project dashboard showed the same five calls and displayed $0.10 after
   rounding. The immediate credits endpoint did not show the debits. On Gen
   staging, receipts, wallet debits and Tinybird attribution also matched
   across 1K, 2K, 4K and reference editing. Never backfill spend from list rates
   or assume another gateway passed through the same promotion.
