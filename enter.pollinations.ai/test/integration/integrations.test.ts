import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { createApiKeyViaApi, test } from "../fixtures.ts";

function sessionHeaders(accountToken: string) {
    return { Authorization: `Bearer ${accountToken}` };
}

test("manages connected apps through the authenticated account", async ({
    accountToken,
}) => {
    const listResponse = await SELF.fetch(
        "http://localhost:3000/api/account/integrations",
        { headers: sessionHeaders(accountToken) },
    );
    expect(listResponse.status).toBe(200);
    expect(await listResponse.json()).toMatchObject({
        data: [
            {
                id: "ca_test",
                toolkit: "github",
                name: "GitHub",
                description: "Code hosting",
                logo: "https://logos.composio.test/github",
                status: "ACTIVE",
            },
        ],
    });

    const toolkitResponse = await SELF.fetch(
        "http://localhost:3000/api/account/integrations/toolkits?search=git",
        { headers: sessionHeaders(accountToken) },
    );
    expect(toolkitResponse.status).toBe(200);
    expect(await toolkitResponse.json()).toEqual({
        data: [
            {
                slug: "github",
                name: "GitHub",
                description: "Code hosting",
                logo: null,
            },
        ],
    });

    const connectResponse = await SELF.fetch(
        "https://gen.pollinations.ai/api/account/integrations",
        {
            method: "POST",
            headers: {
                ...sessionHeaders(accountToken),
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ toolkit: "github" }),
        },
    );
    expect(connectResponse.status).toBe(200);
    expect(await connectResponse.json()).toEqual({
        redirectUrl: "http://localhost:3000/account#connectors",
    });

    const deleteResponse = await SELF.fetch(
        "http://localhost:3000/api/account/integrations/ca_test",
        {
            method: "DELETE",
            headers: sessionHeaders(accountToken),
        },
    );
    expect(deleteResponse.status).toBe(204);
});

// An app the user signed in to sees only the accounts connected through it,
// and so do the keys it creates, whatever consent they claim.
test("keeps a signed-in app's connected apps apart from the owner's", async ({
    accountToken,
}) => {
    const connectionsUser = async (bearer: string) => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/account/integrations",
            { headers: sessionHeaders(bearer) },
        );
        expect(response.status).toBe(200);
        const { data } = (await response.json()) as {
            data: { userId: string }[];
        };
        return data[0].userId;
    };
    const owner = await connectionsUser(accountToken);
    const signIn = await createApiKeyViaApi(accountToken, {
        name: "sign-in",
        accountPermissions: ["keys"],
        consent: { redirectOrigin: "https://app.example" },
    });
    const child = await createApiKeyViaApi(signIn.key, {
        name: "sign-in-child",
        accountPermissions: ["keys"],
        consent: { redirectOrigin: "https://other.example" },
    });
    expect(child.metadata.signInApp).toBe("app.example");

    expect(await connectionsUser(signIn.key)).toBe(`${owner}:app:app.example`);
    expect(await connectionsUser(child.key)).toBe(`${owner}:app:app.example`);
});

test("requires authentication for connected apps", async () => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/integrations",
    );
    expect(response.status).toBe(401);
});

test("documents the auth errors of every connected-app route", async () => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/docs/open-api/generate-schema",
    );
    const spec = (await response.json()) as {
        paths: Record<string, Record<string, { responses: object }>>;
    };
    const operations = Object.entries(spec.paths)
        .filter(([path]) => path.includes("/account/integrations"))
        .flatMap(([path, methods]) =>
            Object.entries(methods).map(([method, operation]) => ({
                route: `${method} ${path}`,
                statuses: Object.keys(operation.responses),
            })),
        );
    expect(operations).toHaveLength(4);
    for (const { route, statuses } of operations) {
        expect(statuses, route).toEqual(expect.arrayContaining(["401", "403"]));
    }
});
