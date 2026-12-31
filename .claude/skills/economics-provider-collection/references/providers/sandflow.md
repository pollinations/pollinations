# Sandflow connector

Canonical vendor `sandflow`. Use the organization's existing `SANDFLOW_API_KEY`
as a bearer token for read-only requests to `https://app.sandflow.ai/api/v1`.
Match the organization to the private vendor journal before recording evidence.

## Verified 2026-12-15

- `GET /billing` returns the current balance in `usage.balance_usd_micro`.
  Divide by 1,000,000 for USD and record the collection time in UTC.
  Confirm funding type and expiry separately from the grant or receipt.
- `GET /models` returns the organization's available models and effort levels.
  For Instant Objects, record the upstream model ID as the model label and
  the returned effort as the SKU. `sand3d-instant-v1` with `dust` is free.
  `low`, `high` and `max` map to `sandflow/sand3d-instant-v1:paid`.
- For a known generation, use `GET /generations/{id}` and read the actual
  `cost.charged.usd_micro` in microdollars. Keep zero charges. Deduplicate by
  generation ID and exclude prompts, generated programs and signed file URLs
  from evidence. Never start a generation for accounting.

For monthly reconciliation, obtain a complete dated usage export or statement
from Sandflow. A monthly export endpoint is unverified. Report coverage gaps
instead of estimating spend from balance changes or token counts. Compare
against production `generation_event_v2` rows with `model_provider_used = 'sandflow'`.
Keep top-ups, provider grants and usage separate.
