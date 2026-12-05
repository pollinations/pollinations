import { SELF } from "cloudflare:test";
import { describe, expect } from "vitest";
import { test } from "../fixtures.ts";

async function createScopedKey(
    accountToken: string,
    name: string,
    accountPermissions: string[],
): Promise<string> {
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/keys",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({
                name,
                type: "secret",
                accountPermissions,
            }),
        },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const { key } = await response.json<{ key: string }>();
    return key;
}

describe("account:agents scope", () => {
    test("allows managing /account/agents without granting key or model admin", async ({
        accountToken,
    }) => {
        const agentsKey = await createScopedKey(accountToken, "Agents only", [
            "agents",
        ]);
        const auth = { Authorization: `Bearer ${agentsKey}` };

        const created = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            {
                method: "POST",
                headers: { "Content-Type": "application/json", ...auth },
                body: JSON.stringify({
                    name: "scoped-prompt-agent",
                    title: "Scoped prompt agent",
                    systemPrompt: "Answer briefly.",
                    baseModel: "openai",
                }),
            },
        );
        expect(created.status, await created.clone().text()).toBe(200);
        const { id } = await created.json<{ id: string }>();

        const listed = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            { headers: auth },
        );
        expect(listed.status).toBe(200);

        const fetched = await SELF.fetch(
            `http://localhost:3000/api/account/agents/${id}`,
            { headers: auth },
        );
        expect(fetched.status).toBe(200);

        const updated = await SELF.fetch(
            `http://localhost:3000/api/account/agents/${id}`,
            {
                method: "PATCH",
                headers: { "Content-Type": "application/json", ...auth },
                body: JSON.stringify({ title: "Updated scoped agent" }),
            },
        );
        expect(updated.status).toBe(200);

        // Must NOT grant key admin or my-models admin.
        const keysList = await SELF.fetch(
            "http://localhost:3000/api/account/keys",
            { headers: auth },
        );
        expect(keysList.status).toBe(403);

        const myModels = await SELF.fetch(
            "http://localhost:3000/api/account/my-models",
            { headers: auth },
        );
        expect(myModels.status).toBe(403);

        const deleted = await SELF.fetch(
            `http://localhost:3000/api/account/agents/${id}`,
            { method: "DELETE", headers: auth },
        );
        expect(deleted.status).toBe(200);
    });

    test("keeps account:keys working for /account/agents", async ({
        accountToken,
    }) => {
        const keysKey = await createScopedKey(accountToken, "Keys admin", [
            "keys",
        ]);
        const response = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            { headers: { Authorization: `Bearer ${keysKey}` } },
        );
        expect(response.status).toBe(200);
    });

    test("refuses keys without account:agents and returns a grant link for agents", async ({
        apiKey,
    }) => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            { headers: { Authorization: `Bearer ${apiKey}` } },
        );
        expect(response.status).toBe(403);

        const { id } = await (
            await SELF.fetch("http://localhost:3000/api/account/key", {
                headers: { Authorization: `Bearer ${apiKey}` },
            })
        ).json<{ id: string }>();

        const grant = `http://localhost:3000/grant?id=${id}&permission=agents&ref=agent_grant`;
        expect((await response.json()).error).toMatchObject({
            message: `API key does not have 'account:agents' permission. Allow it at ${grant}`,
            fixUrl: grant,
        });
    });
});
