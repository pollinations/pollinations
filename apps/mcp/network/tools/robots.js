import { z } from "zod";
import { readText } from "./dns.js";
import { publicUrl } from "./http.js";

const MAX_BYTES = 512000;
const NOTE =
    "robots.txt is a crawler coordination protocol, not access authorization or a security boundary.";

// RFC 9309 2.2.1: groups are lists of user-agent lines followed by rules.
export function parseRobots(text) {
    const groups = [];
    let group = null;
    let inRules = false;
    for (const raw of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
        const line = raw.split("#", 1)[0].trim();
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (key === "user-agent") {
            if (!group || inRules) {
                group = { agents: [], rules: [] };
                groups.push(group);
                inRules = false;
            }
            group.agents.push(value.toLowerCase());
        } else if ((key === "allow" || key === "disallow") && group) {
            inRules = true;
            if (value) group.rules.push({ directive: key, pattern: value });
        }
    }
    return groups;
}

// Decode percent-encoded unreserved octets and uppercase the rest, so
// equivalent spellings compare equal. Non-ASCII is percent-encoded as UTF-8.
function normalize(value) {
    const encoded = value.replace(/%(?:[\da-f]{2})?|[^\x21-\x7e]/gi, (seq) =>
        !(seq.length === 3 && seq[0] === "%")
            ? [...new TextEncoder().encode(seq)]
                  .map(
                      (b) =>
                          `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
                  )
                  .join("")
            : seq,
    );
    return encoded.replace(/%[\da-f]{2}/gi, (seq) => {
        const char = String.fromCharCode(Number.parseInt(seq.slice(1), 16));
        return /[A-Za-z0-9._~-]/.test(char) ? char : seq.toUpperCase();
    });
}

// Linear wildcard match: each literal segment is found in order with
// indexOf, so hostile patterns with many "*" cannot cause backtracking.
function matches(pattern, path) {
    const anchored = pattern.endsWith("$");
    const parts = (anchored ? pattern.slice(0, -1) : pattern)
        .split("*")
        .map(normalize);
    if (!path.startsWith(parts[0])) return false;
    let pos = parts[0].length;
    for (let i = 1; i < parts.length; i++) {
        const last = i === parts.length - 1;
        if (last && anchored) {
            const start = path.length - parts[i].length;
            return start >= pos && path.endsWith(parts[i]);
        }
        const at = path.indexOf(parts[i], pos);
        if (at < 0) return false;
        pos = at + parts[i].length;
    }
    return true;
}

// Specificity is the pattern length in octets, ignoring "*" and "$".
function octets(pattern) {
    return new TextEncoder().encode(normalize(pattern).replace(/[*$]/g, ""))
        .length;
}

export function evaluateRobots(groups, userAgent, target) {
    const path = normalize(target.pathname + target.search);
    const token = userAgent.toLowerCase();
    let selected = groups.filter((g) => g.agents.includes(token));
    let matched = selected.length ? token : null;
    if (!selected.length) {
        selected = groups.filter((g) => g.agents.includes("*"));
        if (selected.length) matched = "*";
    }
    const base = { matched_group: matched, matched_rule: null };
    if (path === "/robots.txt")
        return {
            ...base,
            allowed: true,
            reason: "/robots.txt is always allowed.",
        };
    if (!selected.length)
        return {
            ...base,
            allowed: true,
            reason: "No group matches this user agent and there is no * group.",
        };
    let best = null;
    for (const rule of selected.flatMap((g) => g.rules)) {
        if (!matches(rule.pattern, path)) continue;
        const size = octets(rule.pattern);
        if (
            !best ||
            size > best.size ||
            (size === best.size && rule.directive === "allow")
        )
            best = { ...rule, size };
    }
    if (!best)
        return {
            ...base,
            allowed: true,
            reason: "No rule in the group matches.",
        };
    return {
        ...base,
        allowed: best.directive === "allow",
        matched_rule: { directive: best.directive, pattern: best.pattern },
        reason: `Longest matching rule: ${best.directive}: ${best.pattern}`,
    };
}

export async function checkRobots(value, userAgent) {
    const target = publicUrl(value);
    const robotsUrl = new URL("/robots.txt", target);
    const signal = AbortSignal.timeout(10000);
    const redirects = [];
    let current = robotsUrl;
    const done = (status, decision) => ({
        url: target.href,
        user_agent: userAgent,
        robots_url: robotsUrl.href,
        final_robots_url: current.href,
        robots_status: status,
        redirects,
        ...decision,
        note: NOTE,
    });
    const unknown = (allowed, reason) => ({
        matched_group: null,
        matched_rule: null,
        allowed,
        reason,
    });
    for (;;) {
        let response;
        try {
            response = await fetch(current, {
                redirect: "manual",
                signal,
                headers: {
                    Accept: "text/plain",
                    "User-Agent":
                        "Pollinations-Network/1.0 (hello@pollinations.ai)",
                },
            });
        } catch {
            return done(
                null,
                unknown(
                    false,
                    "robots.txt was unreachable; assume disallowed.",
                ),
            );
        }
        const location = response.headers.get("location");
        if ([301, 302, 303, 307, 308].includes(response.status) && location) {
            await response.body?.cancel();
            if (redirects.length >= 5)
                return done(
                    response.status,
                    unknown(
                        true,
                        "More than five redirects; robots.txt is unavailable.",
                    ),
                );
            let next;
            try {
                next = publicUrl(new URL(location, current).href);
            } catch {
                return done(
                    response.status,
                    unknown(
                        false,
                        "robots.txt redirected to a non-public URL; result unknown, assume disallowed.",
                    ),
                );
            }
            redirects.push(next.href);
            current = next;
            continue;
        }
        if (response.status >= 400 && response.status < 500) {
            await response.body?.cancel();
            return done(
                response.status,
                unknown(
                    true,
                    "robots.txt is unavailable (4xx); everything is allowed.",
                ),
            );
        }
        if (!response.ok) {
            await response.body?.cancel();
            return done(
                response.status,
                unknown(
                    false,
                    "robots.txt is unreachable (5xx); assume disallowed.",
                ),
            );
        }
        const { text } = await readText(response, MAX_BYTES);
        return done(
            response.status,
            evaluateRobots(parseRobots(text), userAgent, target),
        );
    }
}

export const robotsTools = [
    [
        "check_robots_rules",
        "Check whether a site's robots.txt allows a crawler to fetch a public URL, following RFC 9309: exact case-insensitive user-agent group matching (falling back to *), merged groups, longest-match Allow/Disallow with * and $ patterns. user_agent is the crawler's product token, e.g. Googlebot. Fetches /robots.txt with Pollinations' own User-Agent; 4xx means allowed, 5xx or network failure means disallowed. Not access authorization or a security boundary.",
        {
            url: z.string().url().max(2048),
            user_agent: z
                .string()
                .trim()
                .regex(/^(?:\*|[A-Za-z_-]{1,99})$/)
                .default("*")
                .describe(
                    "Crawler product token, e.g. Googlebot; * for the default group",
                ),
        },
        ({ url, user_agent }) => checkRobots(url, user_agent),
    ],
];
