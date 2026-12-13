import type { Logger } from "@logtape/logtape";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { TRACKED_REFERRAL_REFS } from "@shared/http/referral-refs.ts";
import { Hono } from "hono";
import { createAuth } from "../auth.ts";
import type { Env } from "../env.ts";

const REFERRAL_INGEST_TIMEOUT_MS = 5_000;

async function trackReferral(
    env: CloudflareBindings,
    ref: string,
    headers: Headers,
    log: Logger,
): Promise<void> {
    const timestamp = new Date().toISOString();
    let loggedIn: boolean | null = null;
    try {
        const session = await createAuth(env).api.getSession({
            headers,
            query: { disableRefresh: true },
        });
        loggedIn = Boolean(session?.user);
    } catch (error) {
        // Keep the arrival even when session lookup fails; unknown is not signed out.
        log.warn("Could not determine referral login status: {error}", {
            error,
        });
    }

    const response = await fetch(
        getTinybirdDatasourceIngestUrl(
            env.TINYBIRD_INGEST_URL,
            "referral_event",
        ),
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${env.TINYBIRD_INGEST_TOKEN}`,
                "Content-Type": "application/x-ndjson",
            },
            body: JSON.stringify({
                timestamp,
                ref,
                metadata: JSON.stringify({ logged_in: loggedIn }),
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(REFERRAL_INGEST_TIMEOUT_MS),
        },
    );

    await response.body?.cancel();
    if (!response.ok) {
        log.warn("Referral event ingest failed: status={status}", {
            status: response.status,
        });
    }
}

export const referralRoutes = new Hono<Env>().post("/", (c) => {
    const ref = c.req.query("ref");

    if (ref && TRACKED_REFERRAL_REFS.includes(ref)) {
        c.executionCtx.waitUntil(
            trackReferral(c.env, ref, c.req.raw.headers, c.get("log")).catch(
                (error) =>
                    c.get("log").warn("Referral event ingest failed: {error}", {
                        error,
                    }),
            ),
        );
    }

    return c.body(null, 204);
});
