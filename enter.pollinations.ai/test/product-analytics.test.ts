import {
    createExecutionContext,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { productPageViewSchema } from "@shared/product-analytics.ts";
import { afterEach, expect, vi } from "vitest";
import { signInFailureReason } from "../src/auth.ts";
import { productAnalyticsRoutes } from "../src/routes/product-analytics.ts";
import { signupEmailDomain } from "../src/services/signup-domains.ts";
import { captureProductEvent } from "../src/utils/product-analytics.ts";
import { test } from "./fixtures.ts";

afterEach(() => vi.restoreAllMocks());

async function pageView(
    query: Record<string, string>,
    cookie = "",
    overrides: Record<string, string> = {},
    body?: string,
) {
    const ctx = createExecutionContext();
    const response = await productAnalyticsRoutes.fetch(
        new Request(
            `http://localhost:3000/page-view?${new URLSearchParams(query)}`,
            {
                method: "POST",
                headers: {
                    Origin: "http://localhost:3000",
                    Cookie: cookie,
                    ...overrides,
                },
                body,
            },
        ),
        env,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

const VIEW = { page: "/top-up" };

test("page schema accepts only fixed labels and length-capped attribution, never an identifier", () => {
    expect(productPageViewSchema.safeParse(VIEW).success).toBe(true);
    expect(
        productPageViewSchema.safeParse({
            ...VIEW,
            referrer_host: "github.com",
            utm_source: "readme",
            client_id: "pk_abc",
        }).success,
    ).toBe(true);
    expect(
        new URLSearchParams(
            productPageViewSchema.parse(VIEW) as Record<string, string>,
        ).toString(),
    ).toBe("page=%2Ftop-up");
    for (const body of [
        { page: "/top-up?key=secret" },
        { page: "https://example.com" },
        { ...VIEW, flow_id: "0f4b2a6e-1c3d-4e5f-8a9b-0c1d2e3f4a5b" },
        { ...VIEW, user_id: "someone-else" },
        { ...VIEW, event: "payment_completed" },
        { ...VIEW, utm_source: "x".repeat(101) },
    ])
        expect(productPageViewSchema.safeParse(body).success).toBe(false);
});

test("browser cannot submit server events or cross-origin traffic", async () => {
    expect(
        (await pageView({ ...VIEW, event: "payment_completed" })).status,
    ).toBe(400);
    expect(
        (
            await pageView(VIEW, "", {
                Origin: "https://untrusted.example",
            })
        ).status,
    ).toBe(403);
    // Every POST has a body at the edge, so one must not be rejected: the
    // handler reads the query string and never the body.
    expect((await pageView(VIEW, "", {}, "x".repeat(2000))).status).toBe(204);
    expect((await pageView({ page: "x".repeat(2000) })).status).toBe(400);
});

test("signed-out views are recorded without a user and pass attribution through", async ({
    apiKey,
}) => {
    const originalFetch = globalThis.fetch;
    const rows: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (
            new URL(String(input)).searchParams.get("name") === "product_event"
        ) {
            rows.push(JSON.parse(String(init?.body)));
            return new Response(null, { status: 202 });
        }
        return originalFetch(input, init);
    });
    const view = {
        page: "/news",
        referrer_host: "github.com",
        utm_source: "readme",
        utm_campaign: "launch",
        client_id: "pk_app",
    };
    expect((await pageView(view)).status).toBe(204);
    expect(
        (await pageView(view, "", { Authorization: `Bearer ${apiKey}` }))
            .status,
    ).toBe(204);
    expect(rows).toEqual([
        expect.objectContaining({
            ...view,
            event: "page_viewed",
            user_id: "",
        }),
        expect.objectContaining({ user_id: "" }),
    ]);
});

test("website views come only from the sibling site and keep their own event", async () => {
    const originalFetch = globalThis.fetch;
    const rows: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (
            new URL(String(input)).searchParams.get("name") === "product_event"
        ) {
            rows.push(JSON.parse(String(init?.body)));
            return new Response(null, { status: 202 });
        }
        return originalFetch(input, init);
    });
    const websiteView = async (page: string, origin: string) => {
        const ctx = createExecutionContext();
        const response = await productAnalyticsRoutes.fetch(
            new Request(
                `https://enter.pollinations.ai/website-page-view?${new URLSearchParams({ page, utm_source: "reddit" })}`,
                { method: "POST", headers: { Origin: origin } },
            ),
            env,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response.status;
    };
    expect(await websiteView("/play", "https://pollinations.ai")).toBe(204);
    expect(await websiteView("/play", "https://enter.pollinations.ai")).toBe(
        403,
    );
    expect(await websiteView("/keys", "https://pollinations.ai")).toBe(400);
    expect(rows).toEqual([
        expect.objectContaining({
            event: "website_page_viewed",
            page: "/play",
            utm_source: "reddit",
            user_id: "",
        }),
    ]);
});

test("views record the visitor's country from Cloudflare, never the IP", async () => {
    const originalFetch = globalThis.fetch;
    const rows: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (
            new URL(String(input)).searchParams.get("name") === "product_event"
        ) {
            rows.push(JSON.parse(String(init?.body)));
            return new Response(null, { status: 202 });
        }
        return originalFetch(input, init);
    });
    expect(
        (
            await pageView(VIEW, "", {
                "CF-IPCountry": "DE",
                "CF-Connecting-IP": "203.0.113.7",
            })
        ).status,
    ).toBe(204);
    expect(rows).toEqual([
        expect.objectContaining({ page: "/top-up", country: "DE" }),
    ]);
    expect(JSON.stringify(rows)).not.toContain("203.0.113.7");
});

test("page views derive the user from the authenticated session", async ({
    sessionToken,
}) => {
    const originalFetch = globalThis.fetch;
    const rows: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (
            new URL(String(input)).searchParams.get("name") === "product_event"
        ) {
            rows.push(JSON.parse(String(init?.body)));
            return new Response(null, { status: 202 });
        }
        return originalFetch(input, init);
    });
    const user = await env.DB.prepare(
        "SELECT id AS user_id FROM user LIMIT 1",
    ).first<{ user_id: string }>();
    expect(user).toBeTruthy();
    expect(
        (await pageView(VIEW, `better-auth.session_token=${sessionToken}`))
            .status,
    ).toBe(204);
    expect(rows).toEqual([
        {
            event: "page_viewed",
            page: "/top-up",
            user_id: user?.user_id,
            timestamp: expect.any(String),
            environment: "test",
        },
    ]);
});

test("capture reuses Tinybird ingestion and carries the pack key", async () => {
    const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 202 }));
    await captureProductEvent(env, "checkout_started", "user-1", {
        pack_key: "pack-1",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(String(url)).searchParams.get("name")).toBe("product_event");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
        `Bearer ${env.TINYBIRD_INGEST_TOKEN}`,
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
        event: "checkout_started",
        user_id: "user-1",
        pack_key: "pack-1",
        environment: "test",
    });
});

test("delivery failure never fails the caller and is not retried", async () => {
    const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("offline"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
        captureProductEvent(env, "checkout_started", "user-1"),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValue(new Response(null, { status: 503 }));
    await expect(
        captureProductEvent(env, "checkout_started", "user-1"),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
});

test("signing in records the request to GitHub and the resulting session", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    const started = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Referer: "http://localhost:3000/sign-in",
            },
            body: JSON.stringify({ provider: "github" }),
        },
    );
    expect(started.status).toBe(200);
    const cookies = started.headers.get("Set-Cookie") ?? "";
    const state = new URL(
        ((await started.json()) as { url: string }).url,
    ).searchParams.get("state");
    expect(state).toBeTruthy();

    const callback = await SELF.fetch(
        `http://localhost:3000/api/auth/callback/github?code=test-code&state=${state}`,
        { headers: { Cookie: cookies }, redirect: "manual" },
    );
    expect(callback.status).toBe(302);
    await callback.text();

    // Both stages are plain server-side counts: no cookie, no browser id.
    const signIn = mocks.tinybird.state.productEvents.filter((row) =>
        String(row.event).startsWith("sign_in_"),
    );
    // The middle stage splits the loss: a start that never returns was lost at
    // GitHub, a return that never completes was lost in our own callback.
    expect(signIn.map((row) => row.event)).toEqual([
        "sign_in_started",
        "sign_in_returned",
        "sign_in_completed",
    ]);
    expect(signIn[0]?.user_id).toBe("");
    expect(signIn[0]?.flow_id).toBeUndefined();
    expect(signIn[1]?.flow_id).toEqual(expect.any(String));
    expect(signIn[1]?.flow_id).not.toBe(state);
    expect(signIn[2]?.flow_id).toBeUndefined();
    expect(signIn[2]?.user_id).toEqual(expect.any(String));
    expect(signIn[2]?.user_id).not.toBe("");
    // The start carries the page it came from, so the funnel can divide it by
    // views of that same page.
    expect(signIn[0]?.page).toBe("/sign-in");
    // Every stage names the provider, so GitHub and Google funnels separate.
    expect(signIn.map((row) => row.provider)).toEqual([
        "github",
        "github",
        "github",
    ]);
    // A first sign-in also created the user, which is what separates new from
    // returning without joining the daily d1_user snapshot.
    const signup = mocks.tinybird.state.productEvents.find(
        (row) => row.event === "signup_completed",
    );
    expect(signup?.user_id).toBe(signIn[2]?.user_id);
    expect(signup?.provider).toBe("github");
    // The private email domain, so infra-watch can spot bulk sign-ups.
    expect(signup?.email_domain).toBe("example.com");
    // Sign-in stages never carry it.
    expect(signIn.every((row) => row.email_domain === undefined)).toBe(true);
});

test("stale callbacks keep one opaque tag per attempt across returns and failures", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    const attempt = async (state: string) => {
        const events = mocks.tinybird.state.productEvents;
        const start = events.length;
        const callback = await SELF.fetch(
            `http://localhost:3000/api/auth/callback/github?code=test-code&state=${state}`,
            { redirect: "manual" },
        );
        expect(callback.status).toBe(302);
        expect(callback.headers.get("Location")).toContain(
            "error=state_mismatch",
        );
        await callback.text();
        const signIn = events
            .slice(start)
            .filter((row) => String(row.event).startsWith("sign_in_"));
        expect(signIn.map((row) => [row.event, row.reason])).toEqual([
            ["sign_in_returned", undefined],
            ["sign_in_failed", "state_mismatch"],
        ]);
        expect(signIn[1]?.provider).toBe("github");
        const tag = signIn[0]?.flow_id;
        expect(tag).toMatch(/^[a-f0-9]{64}$/);
        expect(signIn[1]?.flow_id).toBe(tag);
        return tag;
    };
    const first = await attempt("used");
    expect(await attempt("used")).toBe(first);
    expect(await attempt("different")).not.toBe(first);
});

test("a callback from a start the browser already replaced is not a return", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    const start = async () => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/auth/sign-in/social",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ provider: "github" }),
            },
        );
        const { url } = (await response.json()) as { url: string };
        return {
            state: new URL(url).searchParams.get("state"),
            cookie: response.headers.get("Set-Cookie") ?? "",
        };
    };
    const callback = async (state: string | null, cookie: string) => {
        const response = await SELF.fetch(
            `http://localhost:3000/api/auth/callback/github?code=test-code&state=${state}`,
            { headers: { Cookie: cookie }, redirect: "manual" },
        );
        await response.text();
    };
    const returns = () =>
        mocks.tinybird.state.productEvents
            .filter((row) =>
                ["sign_in_returned", "sign_in_failed"].includes(
                    String(row.event),
                ),
            )
            .map((row) => [row.event, row.reason]);

    const first = await start();
    // The second start overwrites the browser's state cookie.
    const second = await start();
    await callback(first.state, second.cookie);
    // Neither a return nor a failure, so it can't count as user-side either.
    expect(returns()).toEqual([]);
    // A callback without the cookie still counts. Better Auth reports it as
    // state_mismatch, so Infra Watch's floor on all returns still sees it.
    await callback(first.state, "");
    expect(returns()).toEqual([
        ["sign_in_returned", undefined],
        ["sign_in_failed", "state_mismatch"],
    ]);
});

test("a sign-in whose destination carries ?error= is not a failure", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    const started = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                provider: "github",
                callbackURL: "/?error=from-the-app",
            }),
        },
    );
    const state = new URL(
        ((await started.json()) as { url: string }).url,
    ).searchParams.get("state");
    const callback = await SELF.fetch(
        `http://localhost:3000/api/auth/callback/github?code=test-code&state=${state}`,
        {
            headers: { Cookie: started.headers.get("Set-Cookie") ?? "" },
            redirect: "manual",
        },
    );
    expect(callback.headers.get("Location")).toContain("error=from-the-app");
    await callback.text();

    expect(
        mocks.tinybird.state.productEvents
            .filter((row) => String(row.event).startsWith("sign_in_"))
            .map((row) => row.event),
    ).toEqual(["sign_in_started", "sign_in_returned", "sign_in_completed"]);
});

test("a sign-in failure reason outside the known codes is recorded as other", () => {
    expect(signInFailureReason("state_mismatch")).toBe("state_mismatch");
    expect(signInFailureReason("BANNED_USER")).toBe("BANNED_USER");
    // A provider's redirect can echo an identifier or a token.
    expect(
        signInFailureReason("gho_16C7e42F292c6912E7710c838347Ae178B4a"),
    ).toBe("other");
    expect(signInFailureReason("user@example.com")).toBe("other");
});

test("a sign-up records only a private registrable email domain", () => {
    expect(signupEmailDomain("x@mail.farm.co.uk")).toBe("farm.co.uk");
    expect(signupEmailDomain("x@a_1.sub.test.")).toBe("sub.test");
    expect(signupEmailDomain("x@school.k12.ca.us")).toBe("school.k12.ca.us");
    expect(signupEmailDomain("x@mail.bücher.de")).toBe("xn--bcher-kva.de");
    expect(signupEmailDomain("x@gmail.com")).toBeUndefined();
    expect(signupEmailDomain("x@fastmail.com")).toBeUndefined();
    // Relays many people share never count as one domain's sign-ups.
    expect(
        signupEmailDomain("1234+octo@users.noreply.github.com"),
    ).toBeUndefined();
    expect(signupEmailDomain("x@privaterelay.appleid.com")).toBeUndefined();
    for (const relay of [
        "mozmail.com",
        "simplelogin.fr",
        "simplelogin.io",
        "8shield.net",
        "pass2mail.com",
        "passmail.com",
        "passinbox.com",
        "passfwd.com",
    ])
        expect(signupEmailDomain(`x@${relay}`)).toBeUndefined();
    expect(signupEmailDomain("x@co.uk")).toBeUndefined();
    expect(signupEmailDomain('x@a.b"c.com')).toBeUndefined();
});

test("a start from an untracked page stays out of the funnel ratio", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    const started = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Referer: "https://pollinations.ai/some/other/page",
            },
            body: JSON.stringify({ provider: "github" }),
        },
    );
    expect(started.status).toBe(200);
    const start = mocks.tinybird.state.productEvents.find(
        (row) => row.event === "sign_in_started",
    );
    expect(start?.page ?? "").toBe("");
    // The host is recorded even when the path is not one of ours: most starts
    // come from outside the tracked routes and would otherwise be one bucket.
    expect(start?.referrer_host).toBe("pollinations.ai");
});

test("Infra Watch's sign-in probe starts a sign-in without counting as one", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    const started = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Infra-Watch-Probe": "1",
            },
            body: JSON.stringify({ provider: "github" }),
        },
    );
    expect(started.status).toBe(200);
    expect((await started.json()).url).toContain("github.com");
    expect(
        mocks.tinybird.state.productEvents.some(
            (row) => row.event === "sign_in_started",
        ),
    ).toBe(false);
});

test("an external path that collides with one of our routes is not our page", async ({
    mocks,
}) => {
    await mocks.enable("github", "tinybird");
    // '/' is a route of ours, so matching the path alone would credit this
    // start to our landing page.
    const started = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Referer: "https://pollinations.ai/",
            },
            body: JSON.stringify({ provider: "github" }),
        },
    );
    expect(started.status).toBe(200);
    const start = mocks.tinybird.state.productEvents.find(
        (row) => row.event === "sign_in_started",
    );
    expect(start?.referrer_host).toBe("pollinations.ai");
    expect(start?.page ?? "").toBe("");
});
