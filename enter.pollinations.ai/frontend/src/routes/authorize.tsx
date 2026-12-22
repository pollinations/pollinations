import { parseScopeList } from "@shared/auth/authorize-config.ts";
import { createFileRoute } from "@tanstack/react-router";
import { Authorize } from "../components/auth/authorize.tsx";
import { pageTitle } from "../page-meta.ts";

function parseList(val: unknown): string[] | null {
    // navigate() JSON-encodes arrays, so /device's forwarded list is an array.
    if (Array.isArray(val))
        return parseList(
            val.filter((item) => typeof item === "string").join(","),
        );
    if (!val || typeof val !== "string") return null;
    const items = val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    return items.length ? items : null;
}

function parseNumber(val: unknown): number | null {
    // navigate() keeps numbers, so /device's budget 0 arrives as 0, not "0".
    if (val == null || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

export const Route = createFileRoute("/authorize")({
    head: ({ match }) => ({
        meta: [
            {
                title: pageTitle(
                    match.search.user_code ? "/device" : "/authorize",
                ),
            },
        ],
    }),
    component: Authorize,
    validateSearch: (search: Record<string, unknown>) => {
        const result: {
            redirect_url?: string;
            user_code?: string;
            app_key?: string;
            state?: string;
            response_type?: string;
            code_challenge?: string;
            code_challenge_method?: string;
            models?: string[] | null;
            budget?: number | null;
            expiry?: number | null;
            scope?: string[] | null;
        } = {
            // Canonical OAuth name is `redirect_uri`; keep `redirect_url`
            // as a legacy alias so existing apps keep working.
            redirect_url:
                (search.redirect_uri as string) ||
                (search.redirect_url as string) ||
                "",
        };

        if (search.user_code && typeof search.user_code === "string") {
            result.user_code = search.user_code;
        }

        // Canonical OAuth name is `client_id`; `app_key` is a legacy alias.
        const appKey =
            (search.client_id as string) || (search.app_key as string);
        if (appKey && typeof appKey === "string") {
            result.app_key = appKey;
        }

        // OAuth `state` — echoed back on the callback so the caller can
        // correlate the response and defeat CSRF.
        if (search.state && typeof search.state === "string") {
            result.state = search.state;
        }

        // OAuth 2.1 authorization-code flow: `response_type=code` switches
        // the callback from the legacy fragment token to ?code=...&state=...
        // PKCE (S256) is mandatory for this flow.
        if (search.response_type && typeof search.response_type === "string") {
            result.response_type = search.response_type;
        }
        if (
            search.code_challenge &&
            typeof search.code_challenge === "string"
        ) {
            result.code_challenge = search.code_challenge;
        }
        if (
            search.code_challenge_method &&
            typeof search.code_challenge_method === "string"
        ) {
            result.code_challenge_method = search.code_challenge_method;
        }

        const models = parseList(search.models);
        if (models !== null) result.models = models;

        const budget = parseNumber(search.budget);
        if (budget !== null) result.budget = budget;

        const expiry = parseNumber(search.expiry);
        if (expiry !== null) result.expiry = expiry;

        // Canonical OAuth name is `scope` (space-separated); `permissions`
        // (comma-separated) is a legacy alias. parseScopeList accepts either
        // separator. Router normalizes the URL to the canonical `scope` name.
        const scope =
            parseScopeList(search.scope) ?? parseList(search.permissions);
        if (scope !== null) result.scope = scope;

        return result;
    },
});
