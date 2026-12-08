import { createExecutionContext, env, SELF } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { test } from "./fixtures.ts";

test("the dashboard lists, extends and removes only for the signed-in account", async ({
    sessionToken,
    accountToken,
}) => {
    const headers = { Cookie: `better-auth.session_token=${sessionToken}` };
    const storedAt = "2026-01-02T03:04:05.000Z";
    const expiresAt = "2026-02-01T03:04:05.000Z";
    const listLibrary = vi.fn(async () => ({
        items: [],
        hasMore: false,
        nextCursor: null,
    }));
    const extendLibrary = vi.fn(async () => ({ expiresAt }));
    const deleteUpload = vi.fn(async () => ({
        deleted: true as const,
        id: "one",
    }));
    const removeFromLibrary = vi.fn(async () => null);
    const bindings: Env["Bindings"] = {
        ...env,
        MEDIA_LIBRARY: {
            listLibrary,
            extendLibrary,
            deleteUpload,
            removeFromLibrary,
        },
    };
    const request = (path: string, init?: RequestInit) =>
        worker.fetch(
            new Request(`http://localhost:3000/api/account/media${path}`, init),
            bindings,
            createExecutionContext(),
        );

    const unauthed = await request("");
    expect(unauthed.status).toBe(401);
    const keyOnly = await request("", {
        headers: { Authorization: `Bearer ${accountToken}` },
    });
    expect(keyOnly.status).toBe(401);
    expect(listLibrary).not.toHaveBeenCalled();
    const response = await request("?limit=5&user_id=another-account", {
        headers,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await response.json();
    const session = await SELF.fetch(
        "http://localhost:3000/api/auth/get-session",
        { headers },
    );
    const {
        user: { id: userId },
    } = await session.json<{ user: { id: string } }>();
    expect(listLibrary).toHaveBeenCalledWith(userId, null, {
        limit: 5,
    });
    const filtered = await request("?q=+beach+&source=uploaded&type=audio", {
        headers,
    });
    expect(filtered.status).toBe(200);
    await filtered.json();
    expect(listLibrary).toHaveBeenLastCalledWith(userId, null, {
        limit: 20,
        q: "beach",
        source: "uploaded",
        type: "audio",
    });
    expect((await request("?source=shared", { headers })).status).toBe(400);
    expect((await request("?type=document", { headers })).status).toBe(400);
    expect((await request("?cursor=bad", { headers })).status).toBe(400);
    const body = JSON.stringify({ storedAt, user_id: "another-account" });
    const extend = await request("/one/extend", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
    });
    expect(await extend.json()).toEqual({ expiresAt });
    const deletion = {
        method: "DELETE",
        headers: { ...headers, "content-type": "application/json" },
        body,
    };
    expect(
        (
            await request("/one", {
                ...deletion,
                headers: { "content-type": "application/json" },
            })
        ).status,
    ).toBe(401);
    expect(deleteUpload).not.toHaveBeenCalled();
    expect((await request("/one", deletion)).status).toBe(200);
    expect(deleteUpload).toHaveBeenCalledWith(userId, "one", storedAt);
    const removal = await request("/two/remove", { method: "POST", headers });
    expect(removal.status).toBe(404);
    expect(removeFromLibrary).toHaveBeenCalledWith(userId, "two");
    expect((await request("?limit=26", { headers })).status).toBe(400);
    bindings.MEDIA_LIBRARY = {
        ...bindings.MEDIA_LIBRARY,
        listLibrary: vi.fn(async () => 429 as const),
        extendLibrary: vi.fn(async () => 429 as const),
    };
    const limitedList = await request("", { headers });
    const limitedExtend = await request("/one/extend", {
        ...deletion,
        method: "POST",
    });
    for (const response of [limitedList, limitedExtend]) {
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
    }
    expect(extendLibrary).toHaveBeenCalledWith(userId, null, "one", storedAt);
});
