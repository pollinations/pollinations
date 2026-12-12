import { env, SELF } from "cloudflare:test";
import * as schema from "@shared/db/better-auth.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, test } from "./fixtures.ts";

test("PATCH /api/stripe/auto-top-up rejects cross-subdomain cookie requests (CSRF)", async ({
    sessionToken,
}) => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/stripe/auto-top-up",
        {
            method: "PATCH",
            headers: {
                cookie: `better-auth.session_token=${sessionToken}`,
                "content-type": "application/json",
                "sec-fetch-site": "same-site",
            },
            body: JSON.stringify({ enabled: false }),
        },
    );
    expect(response.status).toBe(401);
});

test("POST /api/stripe/billing/portal rejects banned users", async ({
    sessionToken,
    user,
}) => {
    const db = drizzle(env.DB);
    await db
        .update(schema.user)
        .set({ banned: true, banReason: "abuse" })
        .where(eq(schema.user.id, user.id));

    const response = await SELF.fetch(
        "http://localhost:3000/api/stripe/billing/portal",
        {
            method: "POST",
            headers: {
                cookie: `better-auth.session_token=${sessionToken}`,
                "content-type": "application/json",
                "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify({}),
        },
    );
    expect(response.status).toBe(403);
});

test("GET /api/stripe/billing rejects banned users", async ({
    sessionToken,
    user,
}) => {
    const db = drizzle(env.DB);
    await db
        .update(schema.user)
        .set({ banned: true, banReason: "abuse" })
        .where(eq(schema.user.id, user.id));

    const response = await SELF.fetch(
        "http://localhost:3000/api/stripe/billing",
        {
            method: "GET",
            headers: {
                cookie: `better-auth.session_token=${sessionToken}`,
                "sec-fetch-site": "same-origin",
            },
        },
    );
    expect(response.status).toBe(403);
});
