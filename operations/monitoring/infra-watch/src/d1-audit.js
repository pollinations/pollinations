// Direct D1 API calls appear in Cloudflare's account audit log. Worker bindings don't.
import { withTimeout } from "./delivery.js";

const DATABASE = "fc771b05-4e24-48bf-980c-d09f21279bd1";
const HOUR = 60 * 60_000;
const descriptions = new Map([
    ["Query D1 Database", "query"],
    ["Delete D1 Database", "delete"],
    ["Update D1 Database", "settings"],
    ["Update D1 Database partially", "settings"],
]);

// Send only fixed labels to Discord. Never copy request data or identities.
function unexpected({ actor, raw, resource, action }, allowed) {
    const path = raw?.uri?.split("?")[0].replace(/\/$/, "") ?? "";
    const database = resource?.id ?? path.match(/\/d1\/database\/([^/]+)/)?.[1];
    if (database !== DATABASE) return;
    let operation =
        path.match(/\/(query|raw|import|export|restore)$/)?.[1] ??
        descriptions.get(action?.description);
    if (path.endsWith(`/d1/database/${DATABASE}`)) {
        if (raw.method === "DELETE") operation = "delete";
        if (raw.method === "PATCH" || raw.method === "PUT")
            operation = "settings";
    }
    if (!operation) return;

    // Cloudflare documents token_id but the dashboard also shows token.id.
    if (
        (operation === "query" || operation === "raw") &&
        actor?.type === "account" &&
        actor.context === "api_token" &&
        allowed.has(actor.token_id ?? actor.token?.id)
    )
        return;

    const client = /wrangler/i.test(raw?.user_agent)
        ? "Wrangler"
        : "Cloudflare";
    const context = actor?.context;
    const auth = ["dash", "oauth", "api_token", "api_key", "api"].includes(
        context,
    )
        ? context
        : "unknown";
    const outcome = ["success", "failure"].includes(action?.result)
        ? action.result
        : "unknown";
    return `${operation} · ${client} · ${auth} · ${outcome}`;
}

async function readAudit(account, env, since, before, signal) {
    const token = env.CLOUDFLARE_AUDIT_TOKEN;
    const ids = env.D1_AUDIT_TOKEN_IDS?.split(",").map((id) => id.trim()) ?? [];
    const allowed = new Set(ids);
    if (
        !token ||
        ![3, 4].includes(ids.length) ||
        allowed.size !== ids.length ||
        !ids.every((id) => /^[a-f0-9]{32}$/.test(id))
    )
        throw new Error("missing audit configuration");

    const url = new URL(
        `https://api.cloudflare.com/client/v4/accounts/${account}/logs/audit`,
    );
    url.search = new URLSearchParams({
        resource_id: DATABASE,
        since: new Date(since).toISOString(),
        before: new Date(before).toISOString(),
        limit: "1000",
    });
    const events = new Map();
    const cursors = new Set();
    for (;;) {
        const response = await fetch(url, {
            signal,
            // Workers reject "error"; a redirect is not ok, so it still fails below.
            redirect: "manual",
            headers: { authorization: `Bearer ${token}` },
        });
        if (!response.ok) throw new Error("audit request failed");
        const { success, result, result_info } = await response.json();
        if (!success || !Array.isArray(result))
            throw new Error("invalid audit response");
        for (const event of result) {
            const label = unexpected(event, allowed);
            if (!label) continue;
            const time = Date.parse(event.action?.time);
            if (!event.id || !Number.isFinite(time))
                throw new Error("invalid audit event");
            events.set(event.id, { time, label });
        }
        const cursor = result_info?.cursor;
        if (!cursor) return events;
        if (cursors.has(cursor)) throw new Error("stuck audit cursor");
        cursors.add(cursor);
        url.searchParams.set("cursor", cursor);
    }
}

export async function auditD1(account, env, storage, now, notify) {
    const state = (await storage.get("d1-audit")) ?? {};
    if (
        !env.CLOUDFLARE_AUDIT_TOKEN &&
        !env.D1_AUDIT_TOKEN_IDS &&
        !state.attempt
    )
        return;
    if (now - state.attempt < 5 * 60_000) return;
    state.attempt = now;
    // Overlap for delayed events. Catch up one hour at a time after a failed read or post.
    state.through ??= now;
    const before = Math.min(now, state.through + HOUR);
    const link = `[Review Cloudflare audit logs](https://dash.cloudflare.com/${account}/settings/audit-log?resource_id=${DATABASE})`;
    let events;
    try {
        events = await withTimeout(15_000, (signal) =>
            readAudit(account, env, state.through - HOUR, before, signal),
        );
    } catch (error) {
        // Fixed messages only: readAudit never puts request data in them.
        console.error(`D1 audit read failed: ${error.message}`);
        state.failures = (state.failures ?? 0) + 1;
        if (state.failures >= 3 && !state.warned)
            state.warned = Boolean(
                await notify(
                    "Production D1 audit unavailable",
                    `Check the audit token and API. ${link}`,
                ),
            );
        return storage.put("d1-audit", state);
    }
    const seen = new Set(state.seen);
    const fresh = [...events].filter(([id]) => !seen.has(id));
    if (fresh.length) {
        const lines = fresh
            .slice(0, 5)
            .map(([, e]) => `${new Date(e.time).toISOString()} · ${e.label}`);
        const title = "Unexpected production D1 access";
        const text = [
            `${fresh.length} new audit ${fresh.length === 1 ? "event" : "events"}`,
            ...lines,
            link,
        ].join("\n");
        if (!(await notify(title, text, fresh.length)))
            return storage.put("d1-audit", state);
    }
    await storage.put("d1-audit", {
        attempt: now,
        through: before,
        seen: [...events]
            .filter(([, e]) => e.time >= before - HOUR)
            .map(([id]) => id),
    });
}
