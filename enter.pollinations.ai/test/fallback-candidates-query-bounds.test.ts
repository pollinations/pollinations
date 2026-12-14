import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseListingPayload } from "@shared/community-endpoints.ts";
import { fallbackTargetRejection } from "../src/routes/community-endpoints/fallbacks.ts";

/**
 * Extracts the `GET /:id/fallback-candidates` route handler block from
 * `enter.pollinations.ai/src/routes/community-endpoints.ts` to verify its
 * SQL projection, WHERE predicates, LIMIT, and per-action throttling.
 */
function loadFallbackCandidatesHandler(): string {
    const source = readFileSync(
        new URL("../src/routes/community-endpoints.ts", import.meta.url),
        "utf8",
    );
    const start = source.indexOf('"/:id/fallback-candidates"');
    assert.ok(start !== -1, "fallback-candidates route must exist");
    const end = source.indexOf('"/endpoint-agents"', start);
    assert.ok(end !== -1, "next route boundary must exist");
    return source.slice(start, end);
}

test("GET /:id/fallback-candidates bounds D1 query, omits encryptedBearerToken, and throttles per account", () => {
    const handler = loadFallbackCandidatesHandler();

    assert.match(
        handler,
        /limitAccountAction\s*\(\s*c\s*,\s*"community-fallback-candidates"\s*,\s*user\.id\s*\)/,
        "handler must apply per-account action rate limit",
    );
    assert.doesNotMatch(
        handler,
        /endpoint:\s*schema\.communityEndpoint\s*,/,
        "handler must not SELECT * (including encryptedBearerToken) from community_endpoint",
    );
    assert.match(
        handler,
        /\.where\s*\(/,
        "candidate query must filter rows in SQL with WHERE",
    );
    assert.match(
        handler,
        /eq\s*\(\s*schema\.communityEndpoint\.type\s*,\s*"proxy"\s*\)/,
        "candidate query must restrict type to proxy in SQL",
    );
    assert.match(
        handler,
        /\.limit\s*\(\s*\d+\s*\)/,
        "candidate query must apply a defensive SQL LIMIT",
    );
});

test("fallbackTargetRejection works on projected rows without encryptedBearerToken", () => {
    const primary = {
        modelId: "alice/my-proxy",
        ownerUserId: "user-alice",
        modality: "text" as const,
        imagePricing: "request" as const,
        paidOnly: false,
        prices: parseListingPayload(
            "proxy",
            JSON.stringify({
                bearerTokenCiphertext: "enc-primary",
                api: "chat_completions",
                modality: "text",
                imagePricing: "request",
                paidOnly: false,
                perUserRpm: null,
                fallbacks: [],
                prices: {
                    promptTextPrice: 0.001,
                    completionTextPrice: 0.002,
                },
                inputModalities: ["text"],
            }),
        )!.prices,
        inputModalities: ["text" as const],
    };

    const publicCandidate = {
        ownerUserId: "user-bob",
        name: "cheap-proxy",
        type: "proxy" as const,
        visibility: "public" as const,
        pendingVisibility: null,
        pendingAt: null,
        payload: JSON.stringify({
            bearerTokenCiphertext: "enc-dummy",
            api: "chat_completions",
            modality: "text",
            imagePricing: "request",
            paidOnly: false,
            perUserRpm: null,
            fallbacks: [],
            prices: {
                promptTextPrice: 0.0005,
                completionTextPrice: 0.001,
            },
            inputModalities: ["text"],
        }),
        pendingPayload: null,
    };

    const privateOtherCandidate = {
        ...publicCandidate,
        name: "secret-proxy",
        visibility: "private" as const,
    };

    assert.equal(
        fallbackTargetRejection(primary, "bob/cheap-proxy", publicCandidate),
        null,
        "eligible public proxy candidate must be accepted with projected columns",
    );
    assert.notEqual(
        fallbackTargetRejection(
            primary,
            "bob/secret-proxy",
            privateOtherCandidate,
        ),
        null,
        "other tenant private proxy must be concealed/rejected",
    );
});
