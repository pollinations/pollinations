# Security policy

## Report privately

Report security problems through [GitHub private vulnerability reporting](https://github.com/pollinations/pollinations/security/advisories/new), not in public issues. Include:

- The affected URL, component and version, where applicable.
- A description, reproduction steps or a minimal proof of concept.
- The potential impact and any suggested fix.

We publish each confirmed report as a security advisory once its fix is deployed. If a fix takes longer than 7 days, we tell you and agree a new date. Duplicates and reports that are not vulnerabilities are closed without publishing. Informational findings, or ones without real security impact, are closed without reward. Never post other people's private data or credentials anywhere.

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

Accepted risk: anyone can start a device-code login for the polli CLI and send the code to someone else. If that person approves it, the device gets the same access as their own CLI login, including their Connectors and Computer. GitHub's CLI device login works the same way. Approving a code you did not start yourself is phishing, not a vulnerability, so reports of this are closed without a reward ([GHSA-h2m7](https://github.com/pollinations/pollinations/security/advisories/GHSA-h2m7-qm24-3q74)).

Sign-in without an App Key (`/authorize` or `<polli-connect>` without a `client_id`) may redirect to a plain `http://` website. This is by design: the consent screen shows the target host and the user decides. Registered App Keys must use `https://`, except loopback addresses for local apps. Please don't report plain `http://` keyless redirects as vulnerabilities.

## Testing boundaries

You may test the live services (website, API, auth and billing, media, MCP servers) under these rules:

- Use your own accounts and keys only. Never access, change or use other users' data, keys, balances or apps. If you see someone else's data, stop and report it without copying or sharing it.
- No load, flood or denial-of-service tests. A single request that proves the bug is enough.
- Stop at a minimal proof: for example one unbilled call, not a drained balance; one request past a limit, not thousands.
- Report within 24 hours of finding a problem.
- Optionally send the header `X-Security-Research: <your GitHub username>`.
- No social engineering, and no testing of third-party providers' infrastructure.

In our logs, abuse and research look the same. Findings made by breaking these rules earn nothing, and our usual abuse handling applies. These rules do not override our [Terms of Service](https://pollinations.ai/terms).

## Responses and rewards

We prioritize reports by demonstrated impact and available capacity. We cannot guarantee a fix timeline.

Pollinations offers no cash bounties. We pay only for reports we confirm and fix. When we publish your advisory, you earn quest credit for its severity: $2 for low, $7 for medium, $15 for high, $30 for critical. We set the severity when we publish. GitHub will ask you to accept the credit on the advisory. Once you do, the reward appears in your quests, once per advisory. A merged pull request in this repository that fixes it earns its author the usual $3 [GitHub contribution reward](https://enter.pollinations.ai/quests). [Connect GitHub](https://enter.pollinations.ai/account) to claim. Rewards are not guaranteed.

_Last updated: 2026-12-16_
