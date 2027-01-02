import { createExecutionContext, env, SELF } from "cloudflare:test";
import { signSessionToken } from "@shared/auth/session-token.ts";
import {
    account as accountTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { site as siteTable } from "@shared/db/sites.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect } from "vitest";
import worker from "../../src/index.ts";
import { removeUserSites } from "../../src/services/sites.ts";
import { test } from "../fixtures.ts";

const MiB = 1024 * 1024;
const manifest = {
    "/index.html": { hash: "a".repeat(32), size: 120 },
    "/app.js": { hash: "b".repeat(32), size: 2048 },
};

type Manifest = Record<string, { hash: string; size: number }>;

// Answers the Cloudflare API calls the sites routes make and records them.
// Other hosts still reach the fixture's fetch mock. `missing` picks the
// buckets Cloudflare asks for.
function fakeCloudflare(
    missing: (manifest: Manifest) => string[][] = () => [["b".repeat(32)]],
) {
    const calls: { method: string; url: string; body: string | FormData }[] =
        [];
    const routed = globalThis.fetch;
    globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
    ) => {
        const request = new Request(input, init);
        if (new URL(request.url).host !== "api.cloudflare.com") {
            return routed(input, init);
        }
        const body = request.headers
            .get("content-type")
            ?.startsWith("multipart/form-data")
            ? await request.formData()
            : await request.text();
        calls.push({ method: request.method, url: request.url, body });
        if (request.url.endsWith("/assets-upload-session")) {
            const { manifest } = JSON.parse(body as string);
            return Response.json({
                success: true,
                result: { jwt: "upload-jwt", buckets: missing(manifest) },
            });
        }
        if (request.url.includes("/workers/assets/upload")) {
            return Response.json({
                success: true,
                result: { jwt: "completion-jwt" },
            });
        }
        return Response.json({ success: true, result: {} });
    }) as typeof fetch;
    return calls;
}

const sites = (
    token: string,
    method: string,
    path = "",
    body?: unknown,
): Promise<Response> =>
    SELF.fetch(`http://localhost:3000/api/account/sites${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

const upload = (token: string, name: string, files: unknown = manifest) =>
    sites(token, "POST", `/${name}/upload`, { manifest: files });

const deleteAccount = (sessionToken: string) =>
    SELF.fetch("http://localhost:3000/api/auth/delete-user", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Cookie: `better-auth.session_token=${sessionToken}`,
            Origin: "http://localhost:3000",
        },
        body: JSON.stringify({}),
    });

async function fixtureUserId() {
    const user = await drizzle(env.DB)
        .select({ id: userTable.id })
        .from(userTable)
        .get();
    if (!user) throw new Error("Missing fixture user");
    return user.id;
}

describe("/api/account/sites", () => {
    test("uploads, publishes, lists and deletes a site", async ({
        accountToken,
    }) => {
        const calls = fakeCloudflare();
        const userId = await fixtureUserId();

        const session = await upload(accountToken, "my-site");
        expect(session.status).toBe(200);
        expect(await session.json()).toEqual({
            uploadUrl:
                "https://api.cloudflare.com/client/v4/accounts/b6ec751c0862027ba269faf7029b2501/workers/assets/upload?base64=true",
            jwt: "upload-jwt",
            buckets: [["b".repeat(32)]],
        });
        expect(calls[0].url).toMatch(
            /\/workers\/dispatch\/namespaces\/pollinations-hosting-test\/scripts\/my-site\/assets-upload-session$/,
        );
        expect(JSON.parse(calls[0].body as string)).toEqual({ manifest });

        const published = await sites(accountToken, "PUT", "/my-site", {
            jwt: "completion-jwt",
        });
        expect(published.status).toBe(200);
        expect(await published.json()).toMatchObject({
            name: "my-site",
            url: "https://my-site.pollinations.app",
            publishedAt: expect.any(String),
            blocked: false,
        });
        expect(calls[1].method).toBe("PUT");
        const metadata = JSON.parse(
            await ((calls[1].body as FormData).get("metadata") as Blob).text(),
        );
        expect(metadata).toMatchObject({
            assets: {
                jwt: "completion-jwt",
                config: { not_found_handling: "single-page-application" },
            },
            tags: [`user-${userId}`],
        });
        expect(metadata).not.toHaveProperty("main_module");

        const list = await sites(accountToken, "GET");
        expect(await list.json()).toMatchObject({
            data: [
                { name: "my-site", url: "https://my-site.pollinations.app" },
            ],
            limits: { sites: 5, bytesPerSite: 200 * MiB },
        });

        const deleted = await sites(accountToken, "DELETE", "/my-site");
        expect(deleted.status).toBe(200);
        expect(calls[2]).toMatchObject({ method: "DELETE" });
        expect(calls[2].url).toMatch(/\/scripts\/my-site$/);
        expect(await drizzle(env.DB).select().from(siteTable)).toEqual([]);
    });

    test("rejects invalid names and manifests before calling Cloudflare", async ({
        accountToken,
    }) => {
        const calls = fakeCloudflare();
        const bigFiles = Object.fromEntries(
            Array.from({ length: 9 }, (_, i) => [
                i ? `/${i}.bin` : "/index.html",
                { hash: String(i).repeat(32), size: 25 * MiB },
            ]),
        );
        const cases: [string, unknown][] = [
            ["My-Site", manifest],
            ["1234-abc", manifest],
            ["www", manifest],
            ["my--site", manifest],
            ["my-site", { "/app.js": manifest["/app.js"] }],
            [
                "my-site",
                {
                    ...manifest,
                    "/big.bin": { hash: "c".repeat(32), size: 26 * MiB },
                },
            ],
            ["my-site", bigFiles],
        ];
        for (const [name, files] of cases) {
            const response = await upload(accountToken, name, files);
            expect(response.status, name).toBe(400);
        }
        expect(calls).toEqual([]);
    });

    test("limits each account to five sites", async ({ accountToken }) => {
        fakeCloudflare();
        for (const name of ["one", "two", "three", "four", "five"]) {
            expect((await upload(accountToken, `site-${name}`)).status).toBe(
                200,
            );
        }
        // Redeploying an owned site still works at the limit.
        expect((await upload(accountToken, "site-one")).status).toBe(200);
        const sixth = await upload(accountToken, "site-six");
        expect(sixth.status).toBe(403);
        expect(await sixth.text()).toContain("at most 5 sites");
    });

    test("the configured account can add sites above the standard count limit", async () => {
        fakeCloudflare(() => []);
        const userId = "test-unlimited-sites-user";
        const db = drizzle(env.DB);
        await db.insert(userTable).values({
            id: userId,
            name: "Official Sites",
            email: "sites@example.com",
        });
        await db.insert(siteTable).values(
            Array.from({ length: 5 }, (_, index) => ({
                name: `existing-${index}`,
                userId,
                createdAt: new Date(),
            })),
        );
        const token = await signSessionToken(env, userId);

        expect((await upload(token, "sixth-site")).status).toBe(200);
        const inline = await sites(token, "PUT", "/seventh-site", {
            files: [{ file: "index.html", data: "<h1>Hello</h1>" }],
        });
        expect(inline.status).toBe(200);
        const list = await sites(token, "GET");
        expect(await list.json()).toMatchObject({
            limits: { sites: Number.MAX_SAFE_INTEGER },
        });
    });

    test("a name isn't claimed where hosting is not configured", async ({
        accountToken,
    }) => {
        const response = await worker.fetch(
            new Request(
                "http://localhost:3000/api/account/sites/my-site/upload",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${accountToken}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ manifest }),
                },
            ),
            { ...env, SITES_DISPATCH_NAMESPACE: undefined },
            createExecutionContext(),
        );
        expect(response.status).toBe(503);
        expect(await drizzle(env.DB).select().from(siteTable)).toEqual([]);
    });

    test("keeps names owned by another account", async ({ accountToken }) => {
        const calls = fakeCloudflare();
        const db = drizzle(env.DB);
        await db.insert(userTable).values({
            id: "other-user",
            name: "Other",
            email: "other@example.com",
        });
        await db.insert(siteTable).values({
            name: "taken",
            userId: "other-user",
            createdAt: new Date(),
        });

        expect((await upload(accountToken, "taken")).status).toBe(409);
        expect(
            (await sites(accountToken, "PUT", "/taken", { jwt: "x" })).status,
        ).toBe(409);
        expect((await sites(accountToken, "DELETE", "/taken")).status).toBe(
            404,
        );
        expect(calls).toEqual([]);
    });

    test("an admin takedown keeps the name reserved", async ({
        accountToken,
    }) => {
        const calls = fakeCloudflare();
        await upload(accountToken, "bad-site");

        const blocked = await SELF.fetch(
            "http://localhost:3000/api/admin/sites/bad-site/block",
            {
                method: "POST",
                headers: { Authorization: `Bearer ${env.PLN_ENTER_TOKEN}` },
            },
        );
        expect(blocked.status).toBe(200);
        expect(calls.at(-1)).toMatchObject({ method: "DELETE" });

        expect((await upload(accountToken, "bad-site")).status).toBe(403);
        expect((await sites(accountToken, "DELETE", "/bad-site")).status).toBe(
            403,
        );
        const list = await sites(accountToken, "GET");
        expect(await list.json()).toMatchObject({
            data: [{ name: "bad-site", blocked: true }],
        });
    });

    test("a takedown during a delete keeps the name reserved", async ({
        accountToken,
    }) => {
        fakeCloudflare();
        await upload(accountToken, "late-block");
        // The admin blocks while the owner's delete waits on Cloudflare.
        const faked = globalThis.fetch;
        globalThis.fetch = (async (
            input: RequestInfo | URL,
            init?: RequestInit,
        ) => {
            const request = new Request(input, init);
            if (request.method === "DELETE") {
                await drizzle(env.DB)
                    .update(siteTable)
                    .set({ blockedAt: new Date() })
                    .where(eq(siteTable.name, "late-block"));
            }
            return faked(input, init);
        }) as typeof fetch;

        expect(
            (await sites(accountToken, "DELETE", "/late-block")).status,
        ).toBe(200);
        expect((await upload(accountToken, "late-block")).status).toBe(403);
    });

    // Runs `during` once, while the first matching request waits on Cloudflare.
    function whileCloudflare(method: string, during: () => Promise<void>) {
        const faked = globalThis.fetch;
        let done = false;
        globalThis.fetch = (async (
            input: RequestInfo | URL,
            init?: RequestInit,
        ) => {
            const url = String(input instanceof Request ? input.url : input);
            if (
                !done &&
                init?.method === method &&
                /\/scripts(\/my-site$|\?tags=)/.test(url)
            ) {
                done = true;
                await during();
            }
            return faked(input, init);
        }) as typeof fetch;
    }

    test("a site can't be freed while it is published or deleted", async ({
        accountToken,
    }) => {
        fakeCloudflare();
        await upload(accountToken, "my-site");
        const publish = () =>
            sites(accountToken, "PUT", "/my-site", { jwt: "completion-jwt" });
        const remove = () => sites(accountToken, "DELETE", "/my-site");
        const during: number[] = [];

        whileCloudflare("PUT", async () => {
            during.push((await remove()).status, (await publish()).status);
        });
        expect((await publish()).status).toBe(200);
        whileCloudflare("DELETE", async () => {
            during.push((await remove()).status, (await publish()).status);
        });
        expect((await remove()).status).toBe(200);

        expect(during).toEqual([409, 409, 409, 409]);
        expect(await drizzle(env.DB).select().from(siteTable)).toEqual([]);
    });

    test("an account can't be deleted while a site is published", async ({
        accountToken,
        sessionToken,
    }) => {
        const calls = fakeCloudflare();
        await upload(accountToken, "my-site");
        await upload(accountToken, "other-site");
        const db = drizzle(env.DB);
        whileCloudflare("PUT", async () => {
            expect((await deleteAccount(sessionToken)).status).toBe(409);
        });

        const published = await sites(accountToken, "PUT", "/my-site", {
            jwt: "completion-jwt",
        });
        expect(published.status).toBe(200);
        // Nothing was deleted or left locked, so a retry works at once.
        expect(calls.some(({ method }) => method === "DELETE")).toBe(false);
        expect((await deleteAccount(sessionToken)).status).toBe(200);
        expect(await db.select().from(siteTable)).toEqual([]);
    });

    test("a site can't be claimed while the account is deleted", async ({
        accountToken,
        sessionToken,
    }) => {
        fakeCloudflare();
        await upload(accountToken, "my-site");
        let claim: Response | undefined;
        whileCloudflare("DELETE", async () => {
            claim = await upload(accountToken, "late-site");
        });

        expect((await deleteAccount(sessionToken)).status).toBe(200);
        expect(claim?.status).toBe(409);
        expect(await drizzle(env.DB).select().from(siteTable)).toEqual([]);
    });

    test("sites stay unclaimable until the account is gone", async ({
        accountToken,
        sessionToken,
    }) => {
        fakeCloudflare();
        await env.DB.exec(
            "CREATE TRIGGER keep_user BEFORE DELETE ON user BEGIN SELECT RAISE(ABORT, 'kept'); END",
        );
        try {
            expect((await deleteAccount(sessionToken)).ok).toBe(false);
            // A second deletion that stops at a busy site keeps the lock.
            const [{ id: userId }] = await drizzle(env.DB)
                .select()
                .from(userTable);
            await drizzle(env.DB)
                .insert(siteTable)
                .values({
                    name: "busy-site",
                    userId,
                    createdAt: new Date(),
                    lockedUntil: new Date(Date.now() + 60_000),
                });
            await expect(removeUserSites(env, userId)).rejects.toThrow();
        } finally {
            await env.DB.exec("DROP TRIGGER keep_user");
        }

        const [owner] = await drizzle(env.DB).select().from(userTable);
        expect(owner.sitesLockedUntil?.getTime()).toBeGreaterThan(
            Date.now() + 60 * 60 * 1000,
        );
        expect((await upload(accountToken, "late-site")).status).toBe(409);
    });

    test("a takedown during a publish asks the admin to repeat it", async ({
        accountToken,
    }) => {
        fakeCloudflare();
        await upload(accountToken, "my-site");
        whileCloudflare("PUT", async () => {
            const blocked = await SELF.fetch(
                "http://localhost:3000/api/admin/sites/my-site/block",
                {
                    method: "POST",
                    headers: { Authorization: `Bearer ${env.PLN_ENTER_TOKEN}` },
                },
            );
            expect(blocked.status).toBe(409);
        });
        expect(
            (await sites(accountToken, "PUT", "/my-site", { jwt: "x" })).status,
        ).toBe(403);
        const [row] = await drizzle(env.DB).select().from(siteTable);
        expect(row.blockedAt).not.toBeNull();
    });

    test("a refused upload can be published again at once", async ({
        accountToken,
    }) => {
        fakeCloudflare();
        await upload(accountToken, "my-site");
        const faked = globalThis.fetch;
        globalThis.fetch = (async (
            input: RequestInfo | URL,
            init?: RequestInit,
        ) =>
            init?.method === "PUT" &&
            String(input).startsWith("https://api.cloudflare.com/")
                ? Response.json({ success: false }, { status: 400 })
                : faked(input, init)) as typeof fetch;
        const publish = () =>
            sites(accountToken, "PUT", "/my-site", { jwt: "expired" });

        expect((await publish()).status).toBe(400);
        globalThis.fetch = faked;
        expect((await publish()).status).toBe(200);
    });

    test("publishes inline files in one request", async ({ accountToken }) => {
        const calls = fakeCloudflare((manifest) => [
            Object.values(manifest).map((file) => file.hash),
        ]);
        const png = btoa("\x89PNG fake");

        const response = await sites(accountToken, "PUT", "/inline-site", {
            files: [
                { file: "index.html", data: "<h1>Hi</h1>" },
                { file: "/img/logo.png", data: png, encoding: "base64" },
                { file: "captions.vtt", data: "WEBVTT" },
            ],
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            url: "https://inline-site.pollinations.app",
            publishedAt: expect.any(String),
        });

        const manifest = JSON.parse(calls[0].body as string).manifest;
        expect(manifest).toEqual({
            "/index.html": { hash: expect.any(String), size: 11 },
            "/img/logo.png": { hash: expect.any(String), size: 9 },
            "/captions.vtt": { hash: expect.any(String), size: 6 },
        });
        const form = calls[1].body as FormData;
        const html = form.get(manifest["/index.html"].hash) as Blob;
        expect(html.type).toBe("text/html");
        expect(await html.text()).toBe(btoa("<h1>Hi</h1>"));
        const logo = form.get(manifest["/img/logo.png"].hash) as Blob;
        expect(logo.type).toBe("image/png");
        expect(await logo.text()).toBe(png);
        const captions = form.get(manifest["/captions.vtt"].hash) as Blob;
        expect(captions.type).toBe("text/vtt");
        const metadata = JSON.parse(
            await ((calls[2].body as FormData).get("metadata") as Blob).text(),
        );
        expect(metadata.assets.jwt).toBe("completion-jwt");
    });

    test("checks inline files before claiming the name", async ({
        accountToken,
    }) => {
        const calls = fakeCloudflare();
        const noIndex = await sites(accountToken, "PUT", "/inline-site", {
            files: [{ file: "app.js", data: "1" }],
        });
        expect(noIndex.status).toBe(400);
        // Rejected before any file is hashed.
        const tooMany = await sites(accountToken, "PUT", "/inline-site", {
            files: Array.from({ length: 1001 }, (_, i) => ({
                file: i ? `${i}.txt` : "index.html",
                data: "1",
            })),
        });
        expect(tooMany.status).toBe(400);
        const tooBig = await sites(accountToken, "PUT", "/inline-site", {
            files: [{ file: "index.html", data: "x".repeat(6 * MiB) }],
        });
        expect(tooBig.status).toBe(413);
        expect(calls).toEqual([]);
        expect(await drizzle(env.DB).select().from(siteTable)).toEqual([]);
    });

    test("API keys need account:machines", async ({ apiKey }) => {
        const response = await sites(apiKey, "GET");
        expect(response.status).toBe(403);
        const { id } = await (
            await SELF.fetch("http://localhost:3000/api/account/key", {
                headers: { Authorization: `Bearer ${apiKey}` },
            })
        ).json();
        // Enter links to its own origin, localhost in tests.
        const grant = `http://localhost:3000/grant?id=${id}&permission=machines&ref=agent_grant`;
        expect((await response.json()).error).toMatchObject({
            message: `API key does not have 'account:machines' permission. Allow it at ${grant}`,
            fixUrl: grant,
        });
    });

    test("a request without a valid key says where to get one", async () => {
        const res = await sites("not-a-key", "GET");
        expect(res.status).toBe(401);
        const { error } = await res.json<{ error: { message: string } }>();
        expect(error.message).toContain("https://enter.pollinations.ai/keys");
    });

    test("deleting the account deletes its sites but keeps takedowns reserved", async ({
        accountToken,
        sessionToken,
    }) => {
        const calls = fakeCloudflare();
        const userId = await fixtureUserId();
        await upload(accountToken, "my-site");
        await upload(accountToken, "bad-site");
        await SELF.fetch(
            "http://localhost:3000/api/admin/sites/bad-site/block",
            {
                method: "POST",
                headers: { Authorization: `Bearer ${env.PLN_ENTER_TOKEN}` },
            },
        );

        const response = await deleteAccount(sessionToken);
        expect(response.status).toBe(200);
        expect(calls.at(-1)).toMatchObject({
            method: "DELETE",
            url: expect.stringMatching(
                new RegExp(
                    `/namespaces/pollinations-hosting-test/scripts\\?tags=user-${userId}%3Ayes$`,
                ),
            ),
        });
        expect(
            await drizzle(env.DB)
                .select({ name: siteTable.name, userId: siteTable.userId })
                .from(siteTable),
        ).toEqual([{ name: "bad-site", userId: null }]);
    });

    test("a failed site cleanup keeps the account", async ({
        accountToken,
        sessionToken,
    }) => {
        fakeCloudflare();
        await upload(accountToken, "my-site");
        const routed = globalThis.fetch;
        globalThis.fetch = (async (
            input: RequestInfo | URL,
            init?: RequestInit,
        ) =>
            new Request(input, init).url.startsWith(
                "https://api.cloudflare.com/",
            )
                ? Response.json({ success: false }, { status: 500 })
                : routed(input, init)) as typeof fetch;

        expect((await deleteAccount(sessionToken)).ok).toBe(false);

        const db = drizzle(env.DB);
        expect(await db.select().from(accountTable)).not.toEqual([]);
        expect(await db.select().from(siteTable)).toHaveLength(1);

        // Also when only a takedown is left, whose script may still be up.
        await db
            .update(siteTable)
            .set({ blockedAt: new Date(), lockedUntil: null });
        expect((await deleteAccount(sessionToken)).ok).toBe(false);
        expect(await db.select().from(accountTable)).not.toEqual([]);
    });

    test("an admin removing a user waits for a site being published", async ({
        sessionToken,
    }) => {
        fakeCloudflare();
        const db = drizzle(env.DB);
        await db
            .update(userTable)
            .set({ role: "admin" })
            .where(eq(userTable.id, await fixtureUserId()));
        await db.insert(userTable).values({
            id: "other-user",
            name: "Other",
            email: "other@example.com",
        });
        await db.insert(siteTable).values({
            name: "their-site",
            userId: "other-user",
            createdAt: new Date(),
            lockedUntil: new Date(Date.now() + 60_000),
        });
        const remove = () =>
            SELF.fetch("http://localhost:3000/api/auth/admin/remove-user", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                    Origin: "http://localhost:3000",
                },
                body: JSON.stringify({ userId: "other-user" }),
            });
        const other = () =>
            db
                .select({ banned: userTable.banned })
                .from(userTable)
                .where(eq(userTable.id, "other-user"));

        expect((await remove()).status).toBe(409);
        expect(await other()).toEqual([{ banned: true }]);

        await db.update(siteTable).set({ lockedUntil: null });
        expect((await remove()).status).toBe(200);
        expect(await other()).toEqual([]);
        expect(await db.select().from(siteTable)).toEqual([]);
    });

    test("an admin removing a user deletes their sites", async ({
        sessionToken,
    }) => {
        const calls = fakeCloudflare();
        const db = drizzle(env.DB);
        await db
            .update(userTable)
            .set({ role: "admin" })
            .where(eq(userTable.id, await fixtureUserId()));
        await db.insert(userTable).values({
            id: "other-user",
            name: "Other",
            email: "other@example.com",
        });
        await db.insert(siteTable).values({
            name: "their-site",
            userId: "other-user",
            createdAt: new Date(),
        });

        const response = await SELF.fetch(
            "http://localhost:3000/api/auth/admin/remove-user",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                    Origin: "http://localhost:3000",
                },
                body: JSON.stringify({ userId: "other-user" }),
            },
        );
        expect(response.status).toBe(200);
        expect(calls.at(-1)?.url).toMatch(/\?tags=user-other-user%3Ayes$/);
        expect(await db.select().from(siteTable)).toEqual([]);
    });
});
