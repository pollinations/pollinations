## Authentication

In the [interactive docs](https://gen.pollinations.ai/docs), select **Connect account** to authorize a docs key using your account. The consent screen defaults to a $5 budget and a 7-day expiry; both are editable. The approved key authenticates the request tester, and the account menu shows your profile and its remaining budget. Requests spend from your account balance. The key budget is checked against the estimate before a request starts. The final charge can exceed the budget.

The connection stays in the current browser tab. Copied examples contain `YOUR_API_KEY`; the docs add your connected key only when sending a request to a Pollinations API. Select **Disconnect** before entering a different key in the request tester. Disconnect clears this tab's connection; it does not revoke the key or disconnect other tabs. Revoke keys on the [Keys page](https://enter.pollinations.ai/keys). Each new consent creates a separate key that remains valid until expiry or revocation. Sandbox and account-management endpoints require their respective permissions; the default docs connection does not grant them.

Use a secret key from [enter.pollinations.ai](https://enter.pollinations.ai/keys) for generation requests. Model listing endpoints work without authentication.

<p align="left"><img src="https://media.pollinations.ai/dab7992b-9bf7-471d-8660-c30ab844f45e" alt="Create secret key dialog with budget, expiry and permissions" width="560"></p>

| Type | Prefix | Use case | Rate limits | Description |
|------|--------|----------|-------------|-------------|
| Secret key | `sk_` | API requests | Depends on the endpoint and model | Personal secret keys stay out of browser code. Browser apps use a user-authorized secret key (`sk_`) from [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay). Secret keys have configurable model permissions, account permissions, and budgets. |
| App key (Pollinations Pay) | `pk_` | Client apps via OAuth / device flow | — | Publishable App Key used as the OAuth `client_id`. Users authorize; your app receives a scoped secret key (`sk_`). |

Use the OAuth authorization-code flow with PKCE for web apps, or the device flow for CLI tools. Each user approves access and your app receives a temporary, scoped `sk_` key. An optional [App Key](https://enter.pollinations.ai/keys) shows your app's name on the consent screen and attributes usage to your app. Sending an App Key as the request credential returns `401`.

Two ways to authenticate generation requests:

- Header: `Authorization: Bearer YOUR_API_KEY`
- Query param: `?key=YOUR_API_KEY`

Use the header whenever you can. Anyone who sees a URL with `?key=` can copy the key, including page visitors, logs and search engines. Never put your own secret key in a link on a web page: generate on your server and serve the saved file instead.

For integration guidance, including OAuth discovery and token exchange, see [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay).

To buy a prepaid API key with USDC without a Pollinations account, see [x402 Prepaid Keys](https://gen.pollinations.ai/docs/tag/x402-prepaid-keys).
