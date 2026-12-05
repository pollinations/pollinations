## x402 Prepaid Keys

Buy a prepaid API key with USDC on Base, without creating a Pollinations account. Choose any amount from $1 to $10,000 in cents; the key's own account gets that much paid credit.

1. `GET https://enter.pollinations.ai/api/x402/keys/1.50` requests a $1.50 key. `POST` works too. The first response is `402` with payment terms in `PAYMENT-REQUIRED`.
2. Use an x402-capable wallet or client to sign those terms, then retry the same request with `PAYMENT-SIGNATURE`. The response contains the secret `key` and its credit in `pollen`, in US dollars.
3. Send `Authorization: Bearer <key>` to `gen.pollinations.ai` generation endpoints. Every model works except Realtime sessions. The key can read `GET https://gen.pollinations.ai/account/balance`, `/account/key` and `/account/key/usage`; other account, media and workspace features need a key from a signed-in account.

Each payment creates a new key. Keep it secret. `GET https://enter.pollinations.ai/api/x402/keys` lists preset amounts; you can also put your own amount in the URL.
