/**
 * Regression tests for the GitHub-client hardening: every
 * credential-bearing fetch in `shared/github/` (the REST/GraphQL client and
 * the GitHub App token mint) must carry an AbortSignal deadline and pin
 * `redirect: "manual"`, so a stalled api.github.com cannot pin the enter
 * control-plane isolate and a 3xx cannot carry the Authorization header
 * onward. Error-body reads are capped so a hostile error page cannot buffer.
 *
 * The enter-side fetches of the same family (github-profile quest pagination,
 * Discord membership, Tinybird ingest) are hardened by the sibling fixes
 * solution264 / solution261 / solution265; this suite pins the shared core.
 */

import {
    __resetGithubAppAuthCache,
    type GithubAppCredentials,
    getInstallationToken,
} from "@shared/github/app-auth.ts";
import { graphql, rest } from "@shared/github/client.ts";
import { ensureConfigured } from "@shared/logger.ts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/** Records every init seen by the mocked fetch. */
type SeenInit = RequestInit | undefined;

/** The error a rejected promise carries, typed for strict assertions. */
async function failureOf(promise: Promise<unknown>): Promise<Error> {
    try {
        await promise;
    } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
    }
    return new Error("unexpectedly resolved");
}

function expectPinned(inits: SeenInit[]): void {
    for (const init of inits) {
        expect(init?.redirect).toBe("manual");
        const signal = init?.signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect((signal as AbortSignal).aborted).toBe(false);
    }
}

/** A fresh RSA key pair per file; the mint signs a real JWT with it. */
let credentials: Promise<GithubAppCredentials> | undefined;
function appCredentials(): Promise<GithubAppCredentials> {
    credentials ??= (async () => {
        const pair = await crypto.subtle.generateKey(
            {
                name: "RSASSA-PKCS1-v1_5",
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash: "SHA-256",
            },
            true,
            ["sign"],
        );
        const pkcs8 = new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", pair.privateKey),
        );
        let binary = "";
        for (const byte of pkcs8) binary += String.fromCharCode(byte);
        const base64 = btoa(binary).replace(/(.{64})/g, "$1\n");
        return {
            appId: "123456",
            privateKey: `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----`,
        };
    })();
    return credentials;
}

beforeAll(async () => {
    await ensureConfigured({ level: "warning" });
});

afterEach(() => {
    vi.restoreAllMocks();
    // The installation token and installation id are module-cached.
    __resetGithubAppAuthCache();
});

describe("GitHub client family hardening", () => {
    it("graphql() and rest() pass an AbortSignal deadline and pin redirects", async () => {
        const inits: SeenInit[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                inits.push(init);
                const url = String(input);
                if (url.endsWith("/graphql")) {
                    return Response.json({
                        data: { viewer: { login: "octocat" } },
                    });
                }
                return Response.json({ login: "octocat" });
            },
        );

        await expect(
            graphql("token", "query { viewer { login } }", {}),
        ).resolves.toEqual({ viewer: { login: "octocat" } });
        await expect(rest("token", "/user")).resolves.toEqual({
            login: "octocat",
        });

        expect(inits).toHaveLength(2);
        expectPinned(inits);
    });

    it("caps the GitHub client error-body snippet", async () => {
        // A small error body passes through for diagnosis. Each call gets a
        // fresh Response: a body can be read only once.
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async () => new Response("rate limited", { status: 403 }),
        );
        const graphqlError = await failureOf(graphql("t", "q", {}));
        expect(graphqlError.message).toContain("403: rate limited");
        const restError = await failureOf(rest("t", "/user"));
        expect(restError.message).toContain("403: rate limited");

        // A body over the cap is dropped wholesale, never buffered.
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async () =>
                new Response(`${"X".repeat(4096)}${"Y".repeat(6000)}`, {
                    status: 500,
                }),
        );
        const oversized = await failureOf(rest("t", "/user"));
        expect(oversized.message).toContain("500");
        expect(oversized.message).not.toContain("XXXX");
        expect(oversized.message.length).toBeLessThan(200);
    });

    it("treats a 3xx as a failure instead of following the redirect", async () => {
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async () =>
                new Response(null, {
                    status: 302,
                    headers: { Location: "https://evil.example/leak" },
                }),
        );
        // A followed redirect would have carried `Authorization: token ...`
        // to the Location host; pinned, the 302 surfaces as the error here.
        const error = await failureOf(graphql("token", "query {}", {}));
        expect(error.message).toContain("302");
    });

    it("mints an installation token with deadlines and pinned redirects on both GitHub App fetches", async () => {
        const inits: SeenInit[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                inits.push(init);
                const url = String(input);
                if (url.endsWith("/app/installations")) {
                    return Response.json([
                        { id: 42, account: { login: "pollinations" } },
                    ]);
                }
                return new Response(
                    JSON.stringify({
                        token: "ghs_test_installation",
                        expires_at: new Date(
                            Date.now() + 3_600_000,
                        ).toISOString(),
                    }),
                    { status: 201 },
                );
            },
        );

        const token = await getInstallationToken(
            await appCredentials(),
            "pollinations",
        );
        expect(token).toBe("ghs_test_installation");
        expect(inits).toHaveLength(2);
        expectPinned(inits);
    });

    it("caps app-auth error bodies on both GitHub App endpoints", async () => {
        const creds = await appCredentials();
        const bigBody = `${"X".repeat(4096)}${"Y".repeat(6000)}`;

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async () => new Response(bigBody, { status: 500 }),
        );
        const listError = await failureOf(
            getInstallationToken(creds, "pollinations"),
        );
        expect(listError.message).toContain(
            "GitHub App GET /app/installations -> 500",
        );
        expect(listError.message).not.toContain("XXXX");
        expect(listError.message.length).toBeLessThan(200);

        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            if (String(input).endsWith("/app/installations")) {
                return Response.json([
                    { id: 42, account: { login: "pollinations" } },
                ]);
            }
            return new Response(bigBody, { status: 502 });
        });
        const mintError = await failureOf(
            getInstallationToken(creds, "pollinations"),
        );
        expect(mintError.message).toContain(
            "GitHub installation token mint -> 502",
        );
        expect(mintError.message).not.toContain("XXXX");
        expect(mintError.message.length).toBeLessThan(200);
    });

    it("rejects a never-settling GitHub fetch at the deadline", {
        timeout: 30_000,
    }, async () => {
        // Fake timers cannot drive AbortSignal.timeout (it uses a host
        // timer; verified in both the node and workerd pools), so this
        // runs against the real 10 s deadline — the only assertion that
        // proves the signal actually fires rather than merely existing.
        vi.spyOn(globalThis, "fetch").mockImplementation(
            (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal;
                    // Without a signal this never settles and the test
                    // times out — the regression we guard against.
                    if (signal instanceof AbortSignal) {
                        if (signal.aborted) {
                            reject(signal.reason ?? new Error("aborted"));
                        } else {
                            signal.addEventListener("abort", () => {
                                reject(signal.reason ?? new Error("aborted"));
                            });
                        }
                    }
                }),
        );
        const startedAt = Date.now();
        await expect(graphql("t", "q", {})).rejects.toThrow();
        const elapsed = Date.now() - startedAt;
        expect(elapsed).toBeGreaterThanOrEqual(9_000);
        expect(elapsed).toBeLessThan(20_000);
    });
});
