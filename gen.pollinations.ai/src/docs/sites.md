## Sites

Free static hosting at `https://<name>.pollinations.app` for Pollinations accounts.

### Publish with polli

```bash
npm install -g @pollinations/cli
polli auth login
npm run build
polli sites deploy ./dist --name my-app   # → https://my-app.pollinations.app
polli sites list
polli sites delete my-app
```

Deploying the same name again replaces the site and uploads only changed files.

### Publish from code or an agent

Send small sites inline, up to 5 MB per request through the REST API or SDK. The MCP transport caps the whole request body at 4 MiB:

```bash
curl -X PUT https://gen.pollinations.ai/account/sites/my-app \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"files": [{"file": "index.html", "data": "<h1>Hello</h1>"}]}'
```

- Binary files take `"encoding": "base64"`. Bigger sites upload in two steps; see the site endpoints under [Account](/docs/tag/account).
- The SDK's `deploySite(name, files)` and the `deploySite` tool of the [Pollinations MCP server](/docs/tag/mcp-servers) send the same request; the tool is subject to the MCP transport's 4 MiB body cap, so use the SDK or `polli sites deploy` for larger inline sites.
- API keys need the `machines` account permission.

### Page loads

```bash
curl "https://gen.pollinations.ai/account/sites/my-app/stats?days=7" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY"
```

Returns page loads per UTC day for up to 30 days. They include repeat loads, bots and link previews, so they are not a number of visitors. Paths with a dot, such as `/favicon.ico` or `/robots.txt`, are left out. Counts can be estimates.

### Rules and limits

- A site is a folder of static files with an `index.html`. Unknown paths serve `index.html`, so single-page apps route on the client.
- Names are 3–32 lowercase letters, digits and hyphens. They start with a letter, end with a letter or digit, and cannot contain `--`; a few, such as `www` and `admin`, are reserved. The first deploy claims the name; deleting the site frees it.
- Standard limit of 5 sites per account; 200 MB and 1,000 files per site; 25 MB per file.
- Sites are public: never put an API key in one. To call Pollinations from a site, use [Pollinations Pay](/docs/tag/pollinations-pay) so visitors can connect their accounts and spend from their own balances.
