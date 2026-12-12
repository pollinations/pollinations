# Security policy

## Report in public

Open a [GitHub issue](https://github.com/pollinations/pollinations/issues) for security problems, as for any other bug. We fix holes in the open rather than hide them. Include:

- The affected URL, component and version, where applicable.
- A description, reproduction steps or a minimal proof of concept.
- The potential impact and any suggested fix.

One exception: if the hole lets anyone drain money or take the service down right now, report it through [GitHub private vulnerability reporting](https://github.com/pollinations/pollinations/security/advisories/new) or [hello@pollinations.ai](mailto:hello@pollinations.ai). We make such reports public within 7 days, fixed or not. Never post other people's private data or credentials anywhere.

Thomas ([@voodoohop](https://github.com/voodoohop)) triages security reports.

## Scope

This policy covers Pollinations-operated services and code in the [pollinations/pollinations repository](https://github.com/pollinations/pollinations), including the website, API, SDK, CLI, MCP server, bots and infrastructure.

Report concrete security impact, such as:

- Unauthorized access, privilege escalation or code execution.
- Exposure of private data or credentials.
- Bypasses of authentication, billing or access controls.
- Exploitable service availability, dependency or deployment vulnerabilities.
- Prompt injection that exposes private data or causes unauthorized tool use or privileged actions.

Unexpected or unsafe model output alone, moderation complaints, self-XSS without impact on others, and ordinary rate-limit responses are not security vulnerabilities under this policy. Report third-party issues to their maintainers unless the vulnerability arises from our integration.

## Testing boundaries

You may test the live services (website, API, auth and billing, media, MCP servers) under these rules:

- Use your own accounts and keys only. Never access, change or use other users' data, keys, balances or apps. If you see someone else's data, stop and report it without copying or sharing it.
- No load, flood or denial-of-service tests. A single request that proves the bug is enough.
- Stop at a minimal proof: for example one unbilled call, not a drained balance; one request past a limit, not thousands.
- Report within 24 hours of finding a problem.
- Optionally send the header `X-Security-Research: <your GitHub username>` so we can tell your requests apart.
- No social engineering, and no testing of third-party providers' infrastructure.

In our logs, abuse and research look the same. Findings made by breaking these rules earn nothing, and our usual abuse handling applies. These rules do not override our [Terms of Service](https://pollinations.ai/terms).

## Responses and rewards

We prioritize reports by demonstrated impact and available capacity. We cannot guarantee a response or fix timeline.

Pollinations is an open-source project and offers no cash bounties. Confirmed reports earn quest credit after maintainer review: $3, $5 or $10 depending on impact, and up to $25 for a critical hole such as free use of paid models, taking over another account, or taking the service down. Fixes merged through a pull request earn the usual contribution reward. Rewards and amounts are not guaranteed.

_Last updated: 2026-12-12_
