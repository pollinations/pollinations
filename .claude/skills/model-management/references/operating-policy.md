# Pollinations model operating policy

These are strategic defaults. The user's explicit, confirmed contract for a specific model overrides a default. Live provider economics, balances, quotas, and candidate priority remain in the ignored `temp` plans and must be rechecked.

## Route selection

- Prefer managed serverless inference.
- Offer the best price on the market without losing money. Compare routes by user price: the provider cost with every fee included (OpenRouter's 5.5%, search, cache storage) times the route's `priceMultiplier`.
- For primaries and fallbacks, prefer Microsoft Foundry when Azure credits cover the exact model and its advertised capabilities, including during promotions. Use Fireworks credits next, then AWS credits, before paying cash. Among compatible cash routes, choose the lowest user price.
- Take every discount and pass it on: the price follows the current cost. State the discount's end date and the cost after it. When the end date is known, open the PR that restores the normal rate at the same time, as a [dated hold](verification-and-prs.md#scheduled-merges-and-holds).
- A multiplier below 1 is only for routes with spare credits: 0.75 on Azure, where the credits are largest, though not on every Azure model, and 0.75 on Anthropic direct. Fireworks and AWS use 1.
- Within the same funding priority, prefer a fallback on an independent provider when possible. A fallback that costs more than the public price is an accepted loss. Show it in the approval row.
- Before choosing a route, enumerate the exact model across the preferred providers, the current provider, and other already-integrated providers. Compare current posted price, credit eligibility, availability, quotas, capabilities, latency, and maturity.
- Do not route to a provider solely because an old model name matches. Verify the exact canonical checkpoint, capabilities, limits, latency, and pricing.
- Direct providers remain valid when the preferred platforms lack an equivalent route or the direct API has a material capability advantage.

## Access and economics

- `paidOnly: false` means the model accepts the Quest balance. Do not move such a service from a funded/credit route to a route that creates cash spend merely because its posted unit price is lower.
- Quest credit (`paidOnly: false`) is for models whose primary route is Azure with enough quota for quest traffic. Every other route, Fireworks included, is `paidOnly: true` unless both maintainers agree otherwise for that model.
- Moving a model from quest credit to paid-only is a customer-visible change: announce it with the same notice as a retirement before it takes effect.
- Provider credits are consumed by traffic volume, not catalog breadth. Prefer moving existing high-volume cash-spend traffic onto an equivalent credit-eligible route over adding low-volume models. When the public price should stay unchanged, set that route's multiplier explicitly.
- InferencePort migrations are eligible only for existing `paidOnly: true` services. A new InferencePort model must also be proposed as `paidOnly: true`.
- Default to `paidOnly: true` when launching a model on direct Fireworks or switching its primary to direct Fireworks. Preserve existing Quest access until explicitly reviewed and approved for change. This includes `tencent/hy4.1-flash`, `tencent/hy4-flash`, `minimax/minimax-m3`, `meta/muse-spark-open` and the hidden `nvidia/nemotron-3.5-lightning:classic` route.
- While prepaid credits remain, default direct Fireworks fallbacks to `paidOnly: false`. The public model still controls Quest eligibility. Quest requests served by this fallback bypass the shared daily paid-backup cap.
- Verify Fireworks credit coverage before rollout. The gateway does not check the provider balance or change `paidOnly` automatically. Review fallback access before credits expire or run out. If coverage lapses, review the route immediately because Quest traffic can incur cash costs outside the cap.
- Confirm `paidOnly` separately for the primary and each fallback. Confirm the model's `priceMultiplier` independently.
- Provider cost, Pollinations multiplier, and billing mechanics are separate concepts. Do not use the multiplier to compensate for missing or inaccurate usage accounting.
- Quality and strategic novelty come before route convenience. A paid-only model may still be worth adding when it is exceptional.

## Catalog scope and lifecycle

- Add a model only when it is differentiated from the public catalog: a new capability, a materially different price or quality point, or a clear user niche. Close older versions of an already-public family as superseded instead of queuing them.
- Migrate public models facing a provider retirement before starting new additions. Decide the successor, alias, and fallback well before the retirement date.
- When a model retires, keep its ID as an alias of the closest successor so existing apps keep working. Retirement candidates come from the usage rule in `operations/scheduled-tasks/model-retirements.md`.
- Do not start or merge a new model whose earliest credible deprecation or retirement date is less than two calendar months away. When provider sources disagree, use the earliest date.
- Treat Preview routes as short-lived: state the retirement date and successor plan in the launch decision.

## Capacity

- Azure Global Standard capacity is not billed while unused; spend is per unit. Size a token-limited deployment so one request at the largest accepted size (prompt plus requested output) fits its per-minute token limit. A lower limit rejects that request with 429 at any traffic level; traffic peaks are the second constraint.
- Size scarce request-based quotas, such as shared image pools, from measured analogous demand. Request an increase only when production shows 429s or demand nears the limit, and set `perUserRpm` so one user cannot exhaust a small pool.

## Fallbacks

- For every model addition or modification, use a fresh web search to discover viable fallback routes across current provider catalogs. Treat search results as discovery only: verify availability and exact-route pricing with current official provider sources and a live probe. Present the best candidate's exact provider, deployment, and upstream model ID, comparing identity, capabilities, parameters, formats, safety/privacy, reliability, latency, price, permissions, billing, and expected load.
- Recommend whether to configure the candidate. A fallback is not automatic: use `none found` when no viable route exists, or recommend `none` with the concrete reason when the best candidate is unacceptable. Flag the resulting reliability gap explicitly.
- Add or change a fallback only after explicit confirmation of the exact pair. Use the shared generic fallback system; do not build a model-specific retry layer.
- Directly probe both routes and force the configured fallback through the full applicable local E2E matrix. Prove permissions, billing, provider attribution, cache behavior, errors, and burst capacity independently for the fallback.
- Provider-managed fallback is distinct from Pollinations fallback. Preserve the provider default unless its tradeoffs require a product decision, and disclose those tradeoffs before editing.
- Flag a fallback that costs more than the price in the approval row and the PR.

## GPUs and latency

- Pollinations-operated GPUs require a separately proven popularity, utilization, reliability, and margin case. Being open-weight is not enough.
- Prefer provider APIs for niche or uncertain-demand models.
- Media requests may run for up to **300 seconds** through the durable generation coordinator. Internally polling an asynchronous provider is allowed behind the synchronous public request contract.
- Verify identical-request disconnect/rejoin, one upstream execution, completed R2 cache retrieval, and once-only wallet and Tinybird settlement.
- A route expected to exceed 300 seconds requires a separately approved asynchronous public contract.
- Do not add slow 3D, video, audio, or specialist media merely for catalog breadth. Test repeated real generations and the slow tail, not one successful request.
- Non-streaming text requests beyond about 125 seconds are unreliable on the public gateway, and the Portkey path stops waiting for upstream response headers at 290 seconds. Measure non-streaming latency for reasoning-heavy routes at the default effort with a realistic hard prompt; if typical requests exceed that budget, resolve it before launch.

## Public catalog contract

- Preserve existing functionality during a provider-only move unless the user explicitly accepts a capability change.
- Keep aliases only when they serve a current compatibility purpose. Do not add speculative aliases.
- Set `addedDate` once for a genuinely new public model; never refresh it for provider, price, or metadata updates.
- Descriptions are user-facing for developers: state practical capabilities or differentiators, never repeat the model title, and never mention internal routing.
- Every new publisher must map to an existing catalog SVG and render correctly.
- One focused PR per model or tightly coupled family.
