import { env, SELF } from "cloudflare:test";
import {
    COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
    COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
    communityEndpointPriceFieldsForModality,
    communityEndpointPrices,
    MAX_COMMUNITY_PRICE_PER_TOKEN,
    parseListingPayload,
    staticFallbackRejection,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import {
    getModels,
    getRegistryModelDefinition,
    type ModelName,
} from "@shared/registry/registry.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, vi } from "vitest";
import { deriveCreateProxyPolicy } from "../../src/routes/community-endpoints/proxy-policy.ts";
import { test } from "../fixtures.ts";

const endpointUrl = "http://localhost:3000/api/account/my-models";

async function approveCommunityModels(): Promise<void> {
    await drizzle(env.DB)
        .update(schema.user)
        .set({ githubId: 36901823 })
        .where(eq(schema.user.githubUsername, "testuser"));
}

async function postModel(
    accountToken: string,
    path: string,
    body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
    const response = await SELF.fetch(`${endpointUrl}${path}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accountToken}`,
        },
        body: JSON.stringify(body),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<Record<string, unknown>>();
}

async function advancePendingPastDelay(id: string): Promise<void> {
    await drizzle(env.DB)
        .update(schema.communityEndpoint)
        .set({
            pendingAt: new Date(
                Date.now() - COMMUNITY_ENDPOINT_CHANGE_DELAY_MS - 1000,
            ),
        })
        .where(eq(schema.communityEndpoint.id, id));
}

async function publishPendingModel(
    accountToken: string,
    id: string,
): Promise<Record<string, unknown>> {
    await advancePendingPastDelay(id);
    return postModel(accountToken, `/${id}/update`, {});
}

async function savedEndpoint(id: string) {
    const [row] = await drizzle(env.DB)
        .select()
        .from(schema.communityEndpoint)
        .where(eq(schema.communityEndpoint.id, id));
    const payload = parseListingPayload("proxy", row.payload);
    if (!payload) throw new Error("Missing proxy payload");
    return {
        baseUrl: row.baseUrl,
        token: await decryptSecret(
            payload.bearerTokenCiphertext,
            env.BETTER_AUTH_SECRET,
        ),
    };
}

describe("community endpoint configuration policy", () => {
    test("lists no models for an account without GitHub", async ({
        accountToken,
    }) => {
        await drizzle(env.DB)
            .update(schema.user)
            .set({ githubId: null, githubUsername: null });

        const response = await SELF.fetch(endpointUrl, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({ data: [] });
    });

    test("creates, reads and edits endpoint-agent modalities without losing unrelated settings", async ({
        accountToken,
    }) => {
        const payload = {
            api: "chat_completions",
            perUserRpm: null,
            inputModalities: ["text", "image", "audio", "video"],
            outputModalities: [
                "text",
                "image",
                "audio",
                "video",
                "3d",
                "embedding",
            ],
        };
        const created = await postModel(accountToken, "/endpoint-agents", {
            name: "multimodal-agent",
            title: "Multimodal agent",
            url: "https://agent.example.com/v1/chat/completions",
            ...payload,
        });
        expect(created).toMatchObject(payload);
        const listed = await SELF.fetch(endpointUrl, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        expect(listed.status).toBe(200);
        expect(await listed.json()).toMatchObject({
            data: [expect.objectContaining({ id: created.id, ...payload })],
        });
        const rateUpdated = await postModel(
            accountToken,
            `/${created.id}/update`,
            {
                perUserRpm: 7,
            },
        );
        expect(rateUpdated).toMatchObject({ ...payload, perUserRpm: 7 });
        const outputUpdated = await postModel(
            accountToken,
            `/${created.id}/update`,
            {
                outputModalities: ["text", "3d"],
            },
        );
        expect(outputUpdated).toMatchObject({
            ...payload,
            perUserRpm: 7,
            outputModalities: ["text", "3d"],
        });
        const inputUpdated = await postModel(
            accountToken,
            `/${created.id}/update`,
            {
                inputModalities: ["text", "image"],
            },
        );
        expect(inputUpdated).toMatchObject({
            ...payload,
            perUserRpm: 7,
            inputModalities: ["text", "image"],
            outputModalities: ["text", "3d"],
        });
        const stored = await drizzle(env.DB, {
            schema,
        }).query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, created.id as string),
        });
        expect(
            parseListingPayload("endpoint_agent", stored?.payload ?? null),
        ).toEqual({
            ...payload,
            perUserRpm: 7,
            inputModalities: ["text", "image"],
            outputModalities: ["text", "3d"],
        });
    });

    test("rejects exact bundled ID collisions without reserving the publisher namespace", async ({
        accountToken,
    }) => {
        await drizzle(env.DB)
            .update(schema.user)
            .set({ githubUsername: "fish-audio" })
            .where(eq(schema.user.githubUsername, "testuser"));
        const create = (name: string) =>
            SELF.fetch(`${endpointUrl}/endpoint-agents`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({
                    name,
                    title: "Test agent",
                    api: "responses",
                    url: "https://agent.example.com/responses",
                }),
            });
        const conflict = await create("s2.1-pro");
        expect(conflict.status).toBe(400);
        expect(await conflict.text()).toContain(
            "conflicts with a bundled model or alias",
        );
        const available = await create("my-own-agent");
        expect(available.status).toBe(200);
        const created = await available.json<{ id: string }>();
        const renamed = await SELF.fetch(
            `${endpointUrl}/${created.id}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({ name: "s2.1-pro" }),
            },
        );
        expect(renamed.status).toBe(400);
        expect(await renamed.text()).toContain(
            "conflicts with a bundled model or alias",
        );
    });
    test("creates a private endpoint agent without proxy credentials or pricing", async ({
        accountToken,
    }) => {
        const created = await postModel(accountToken, "/endpoint-agents", {
            name: "external-agent",
            title: "External agent",
            description: "Runs on its owner's server",
            api: "responses",
            url: "https://agent.example.com/custom/responses?version=1",
            requiredSafetyFeatures: ["sexual"],
        });

        expect(created).toMatchObject({
            modelId: "community/testuser/external-agent",
            type: "endpoint_agent",
            name: "external-agent",
            title: "External agent",
            description: "Runs on its owner's server",
            visibility: "private",
            api: "responses",
            url: "https://agent.example.com/custom/responses?version=1",
            upstreamModel: "external-agent",
            requiredSafetyFeatures: ["sexual"],
            perUserRpm: null,
        });
        expect(created).not.toHaveProperty("bearerToken");
        expect(created).not.toHaveProperty("promptTextPrice");
        expect(created).not.toHaveProperty("fallbacks");

        const stored = await drizzle(env.DB, {
            schema,
        }).query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, created.id as string),
        });
        expect(stored).toMatchObject({
            type: "endpoint_agent",
            baseUrl: "https://agent.example.com/custom/responses?version=1",
            upstreamModel: "external-agent",
            requiredSafetyFeatures: ["sexual"],
            visibility: "private",
        });
        expect(
            parseListingPayload("endpoint_agent", stored?.payload ?? null),
        ).toEqual({
            perUserRpm: null,
            api: "responses",
        });

        const updated = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { requiredSafetyFeatures: ["violence"] },
        );
        expect(updated.requiredSafetyFeatures).toEqual(["violence"]);
        expect(updated.url).toBe(
            "https://agent.example.com/custom/responses?version=1",
        );
    });

    test("rejects proxy-only fields and unapproved public endpoint agents", async ({
        accountToken,
    }) => {
        const request = (body: Record<string, unknown>) =>
            SELF.fetch(`${endpointUrl}/endpoint-agents`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify(body),
            });
        const input = {
            name: "external-agent",
            title: "External agent",
            api: "chat_completions",
            url: "https://agent.example.com/v1/chat/completions",
        };

        const proxyField = await request({
            ...input,
            bearerToken: "must-not-be-stored",
        });
        expect(proxyField.status).toBe(400);

        for (const modalities of [
            { inputModalities: ["3d"] },
            { inputModalities: [] },
            { outputModalities: [] },
            { outputModalities: ["unknown"] },
        ]) {
            const invalid = await request({ ...input, ...modalities });
            expect(invalid.status).toBe(400);
        }

        const publicAgent = await request({
            ...input,
            visibility: "public",
        });
        expect(publicAgent.status).toBe(403);
    });

    test("creates unlisted agents and models without publishing approval", async ({
        accountToken,
    }) => {
        const headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accountToken}`,
        };
        const agentResponse = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    name: "unlisted-agent",
                    title: "Unlisted agent",
                    systemPrompt: "Answer briefly.",
                    baseModel: "openai",
                    visibility: "unlisted",
                }),
            },
        );
        expect(agentResponse.status, await agentResponse.clone().text()).toBe(
            200,
        );
        await expect(agentResponse.json()).resolves.toMatchObject({
            visibility: "unlisted",
            model: "community/testuser/unlisted-agent",
        });

        const publicAgent = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    name: "public-agent",
                    title: "Public agent",
                    systemPrompt: "Answer briefly.",
                    baseModel: "openai",
                    visibility: "public",
                }),
            },
        );
        expect(publicAgent.status).toBe(403);

        const model = await postModel(accountToken, "", {
            name: "unlisted-model",
            title: "Unlisted model",
            visibility: "unlisted",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000002,
        });
        expect(model).toMatchObject({
            visibility: "unlisted",
            promptTextPrice: 0.000002,
            pending: null,
        });

        const publish = await SELF.fetch(
            `${endpointUrl}/${model.id as string}/update`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({ visibility: "public" }),
            },
        );
        expect(publish.status).toBe(403);
    });

    test("identifies invalid agent creation fields", async ({
        accountToken,
    }) => {
        const prompt = {
            name: "validation-agent",
            title: "Validation agent",
            systemPrompt: "Answer briefly.",
            baseModel: "openai",
        };
        for (const [body, field] of [
            [{ ...prompt, mcpServers: ["not-a-server"] }, "mcpServers"],
            [
                {
                    ...prompt,
                    type: "prompt_agent",
                    mcpServers: ["not-a-server"],
                },
                "mcpServers",
            ],
            [{ ...prompt, name: "invalid name" }, "name"],
            [{ ...prompt, title: "" }, "title"],
            [{ ...prompt, baseModel: 42 }, "baseModel"],
            [{ type: "code_agent" }, "repository"],
            [{ ...prompt, type: "unknown" }, "type"],
            [{ ...prompt, type: null }, "type"],
        ] as const) {
            const response = await SELF.fetch(
                "http://localhost:3000/api/account/agents",
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${accountToken}`,
                    },
                    body: JSON.stringify(body),
                },
            );
            expect(response.status).toBe(400);
            const result = await response.json<{
                error: {
                    details: {
                        formErrors: string[];
                        fieldErrors: Record<string, string[]>;
                    };
                };
            }>();
            expect(result.error.details.formErrors).toEqual([]);
            expect(
                result.error.details.fieldErrors[field]?.length,
            ).toBeGreaterThan(0);
        }
    });

    test("accepts an explicit prompt agent type", async ({ accountToken }) => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/account/agents",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({
                    type: "prompt_agent",
                    name: "explicit-prompt-agent",
                    title: "Explicit prompt agent",
                    systemPrompt: "Answer briefly.",
                    baseModel: "openai",
                }),
            },
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({ type: "prompt_agent" });
    });

    test("answers a taken agent or model name with 409 and the existing id", async ({
        accountToken,
    }) => {
        const post = (url: string, body: Record<string, unknown>) =>
            SELF.fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify(body),
            });
        const agentsUrl = "http://localhost:3000/api/account/agents";
        const agent = {
            name: "taken-agent",
            title: "Taken agent",
            systemPrompt: "Answer briefly.",
            baseModel: "openai",
        };
        const created = await post(agentsUrl, agent);
        expect(created.status, await created.clone().text()).toBe(200);
        const { id } = await created.json<{ id: string }>();

        const duplicate = await post(agentsUrl, agent);
        expect(duplicate.status).toBe(409);
        const body = await duplicate.json<{
            error: { code: string; message: string };
        }>();
        expect(body.error.code).toBe("CONFLICT");
        expect(body.error.message).toContain("already registered");
        expect(body.error.message).toContain(id);

        const other = await post(agentsUrl, { ...agent, name: "other-agent" });
        expect(other.status, await other.clone().text()).toBe(200);
        const { id: otherId } = await other.json<{ id: string }>();
        const renamed = await SELF.fetch(`${agentsUrl}/${otherId}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ name: "taken-agent" }),
        });
        expect(renamed.status).toBe(409);
        expect(await renamed.text()).toContain(id);

        const endpointAgent = await post(`${endpointUrl}/endpoint-agents`, {
            name: "taken-agent",
            title: "Taken agent",
            api: "responses",
            url: "https://agent.example.com/responses",
        });
        expect(endpointAgent.status).toBe(409);
        expect(await endpointAgent.text()).toContain(id);
    });

    test("accepts descriptions up to the limit and names it when rejecting", async ({
        accountToken,
    }) => {
        const request = (description: string) =>
            SELF.fetch("http://localhost:3000/api/account/agents", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({
                    name: "long-description-agent",
                    title: "Long description",
                    description,
                    systemPrompt: "Answer briefly.",
                    baseModel: "openai",
                }),
            });

        const maxDescription = "d".repeat(
            COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
        );
        const created = await request(maxDescription);
        expect(created.status, await created.clone().text()).toBe(200);
        expect(await created.json<{ description: string }>()).toMatchObject({
            description: maxDescription,
        });

        const rejected = await request(`${maxDescription}d`);
        expect(rejected.status).toBe(400);
        expect(await rejected.text()).toContain(
            `Description must be at most ${COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH} characters`,
        );
    });

    test("bounds each account's share of the community catalog", async ({
        accountToken,
    }) => {
        const create = (url: string, body: Record<string, unknown>) =>
            SELF.fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify(body),
            });
        const model = {
            name: "token-limit",
            title: "Token limit",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
        };
        const oversized = await create(endpointUrl, {
            ...model,
            bearerToken: "t".repeat(4097),
        });
        expect(oversized.status).toBe(400);

        await env.DB.prepare(
            `INSERT INTO community_endpoint (id, owner_user_id, name, title, base_url, upstream_model)
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
             SELECT 'filler-' || i, (SELECT id FROM user WHERE github_username = 'testuser'),
                    'filler-' || i, 'Filler', 'https://text.example.com/v1', 'filler'
             FROM n`,
        ).run();
        const contenders = await Promise.all(
            ["token-limit-a", "token-limit-b"].map((name) =>
                create(endpointUrl, {
                    ...model,
                    name,
                    bearerToken: "t".repeat(4096),
                }),
            ),
        );
        expect(contenders.map((response) => response.status).sort()).toEqual([
            200, 400,
        ]);

        const overLimit = [
            await create(`${endpointUrl}/endpoint-agents`, {
                name: "one-too-many",
                title: "One too many",
                api: "responses",
                url: "https://agent.example.com/v1/responses",
            }),
            await create("http://localhost:3000/api/account/agents", {
                name: "one-too-many",
                title: "One too many",
                systemPrompt: "Answer briefly.",
                baseModel: "openai",
            }),
        ];
        for (const response of overLimit) {
            expect(response.status).toBe(400);
            expect(await response.text()).toContain(
                "at most 100 community models and agents",
            );
        }
    });

    test("rejects an agent baseModel Gen cannot call", async ({
        accountToken,
    }) => {
        const request = (method: string, path: string, body: object) =>
            SELF.fetch(`http://localhost:3000/api/account/agents${path}`, {
                method,
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify(body),
            });
        const agent = {
            name: "base-model-agent",
            title: "Base model",
            systemPrompt: "Answer briefly.",
        };

        for (const baseModel of [
            "no-such/model-xyz",
            "flux",
            "amazon/bedrock-guardrails",
            "qwen/qwen3guard-gen-8b",
        ]) {
            const rejected = await request("POST", "", {
                ...agent,
                baseModel,
            });
            expect(rejected.status).toBe(400);
            expect(await rejected.text()).toContain(
                `baseModel \\"${baseModel}\\" is not a callable text model`,
            );
        }

        const created = await request("POST", "", {
            ...agent,
            baseModel: "openai",
        });
        expect(created.status, await created.clone().text()).toBe(200);
        const { id, model } = await created.json<{
            id: string;
            model: string;
        }>();

        const renamed = await request("PATCH", `/${id}`, { title: "Renamed" });
        expect(renamed.status, await renamed.clone().text()).toBe(200);
        for (const baseModel of ["no-such/model-xyz", model]) {
            const retargeted = await request("PATCH", `/${id}`, {
                baseModel,
            });
            expect(retargeted.status).toBe(400);
        }
        const wrapped = await request("POST", "", {
            ...agent,
            name: "wrapped-agent",
            baseModel: model,
        });
        expect(wrapped.status).toBe(400);

        // The dashboard resends baseModel on every save, so a stored model
        // that has since been retired must not block other edits.
        await env.DB.prepare(
            "UPDATE community_endpoint SET payload = json_set(payload, '$.baseModel', 'retired-model') WHERE id = ?",
        )
            .bind(id)
            .run();
        const edited = await request("PATCH", `/${id}`, {
            title: "Edited",
            baseModel: "retired-model",
        });
        expect(edited.status, await edited.clone().text()).toBe(200);
    });

    test("keeps a shared agent off its owner's private model", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const model = await postModel(accountToken, "", {
            name: "agent-base",
            title: "Agent base",
            api: "chat_completions",
            url: "https://model.example.com/v1/chat/completions",
            bearerToken: "token",
        });
        const request = (method: string, url: string, body: object) =>
            SELF.fetch(`http://localhost:3000/api/account/${url}`, {
                method,
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify(body),
            });
        const expectRefused = async (
            response: Response,
            message = "Make the model unlisted first",
        ) => {
            const text = await response.text();
            expect(response.status, text).toBe(400);
            expect(text).toContain(message);
        };
        const agent = {
            name: "private-base-agent",
            title: "Private base",
            systemPrompt: "Answer briefly.",
            baseModel: "community/testuser/agent-base",
        };

        for (const visibility of ["unlisted", "public"]) {
            await expectRefused(
                await request("POST", "agents", { ...agent, visibility }),
            );
        }
        const created = await request("POST", "agents", agent);
        expect(created.status, await created.clone().text()).toBe(200);
        const { id } = await created.json<{ id: string }>();
        for (const visibility of ["unlisted", "public"]) {
            await expectRefused(
                await request("PATCH", `agents/${id}`, { visibility }),
            );
            await expectRefused(
                await request("POST", `my-models/${id}/update`, { visibility }),
            );
        }

        const other = await request("POST", "agents", {
            ...agent,
            name: "shared-agent",
            baseModel: "openai",
            visibility: "unlisted",
        });
        expect(other.status, await other.clone().text()).toBe(200);
        const { id: sharedId } = await other.json<{ id: string }>();
        await expectRefused(
            await request("PATCH", `agents/${sharedId}`, {
                baseModel: agent.baseModel,
            }),
        );

        // Once the model is unlisted the agent can be shared, and the model
        // cannot go private again until the agent does.
        await postModel(accountToken, `/${model.id}/update`, {
            visibility: "unlisted",
        });
        const shared = await request("PATCH", `agents/${id}`, {
            visibility: "unlisted",
        });
        expect(shared.status, await shared.clone().text()).toBe(200);
        await expectRefused(
            await request("POST", `my-models/${model.id}/update`, {
                visibility: "private",
            }),
            "Your shared agents use this model: private-base-agent",
        );
        await postModel(accountToken, `/${id}/update`, {
            visibility: "private",
        });
        await postModel(accountToken, `/${model.id}/update`, {
            visibility: "private",
        });
    });

    test("names the field when an agent update is invalid", async ({
        accountToken,
    }) => {
        const request = (method: string, path: string, body: object) =>
            SELF.fetch(`http://localhost:3000/api/account/agents${path}`, {
                method,
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify(body),
            });
        const created = await request("POST", "", {
            name: "field-error-agent",
            title: "Field error",
            systemPrompt: "Answer briefly.",
            baseModel: "openai",
        });
        expect(created.status, await created.clone().text()).toBe(200);
        const { id } = await created.json<{ id: string }>();

        const rejected = await request("PATCH", `/${id}`, {
            mcpServers: ["pollinations", "not-a-server"],
        });
        expect(rejected.status).toBe(400);
        const body = await rejected.json<{ error: { message: string } }>();
        expect(body.error.message).toMatch(/^mcpServers(\.\d+)?: /);
    });

    test("preserves validation error precedence", () => {
        expect(() =>
            deriveCreateProxyPolicy({
                name: "invalid-policy",
                title: "Invalid policy",
                visibility: "public",
                baseUrl: "https://images.example.com/v1",
                bearerToken: "test-provider-token",
                modality: "image",
                imagePricing: "request",
                inputModalities: ["audio"],
                requiredSafetyFeatures: [],
                advertised: { contextLength: 32000 },
                paidOnly: false,
            }),
        ).toThrow("audio input is not supported for image models");
    });

    test.for([
        {
            modality: "text",
            endpoint: (origin: string, path = "v1") => ({
                api: "chat_completions",
                url: `${origin}/${path}/chat/completions`,
            }),
        },
        {
            modality: "image",
            endpoint: (origin: string, path = "v1") => ({
                baseUrl: `${origin}/${path}`,
            }),
        },
    ])(
        "moves a $modality model to another origin only with a token",
        async ({ modality, endpoint }, { accountToken }) => {
            const id = (
                await postModel(accountToken, "", {
                    name: "moving-model",
                    title: "Moving model",
                    modality,
                    ...endpoint("https://old.example.com"),
                    bearerToken: "old-token",
                })
            ).id as string;
            const original = await savedEndpoint(id);

            for (const origin of [
                "https://new.example.com",
                "https://old.example.com:8443",
            ]) {
                const refused = await SELF.fetch(
                    `${endpointUrl}/${id}/update`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            Authorization: `Bearer ${accountToken}`,
                        },
                        body: JSON.stringify(endpoint(origin)),
                    },
                );
                expect(refused.status).toBe(400);
                expect(await refused.text()).toContain("requires bearerToken");
                expect(await savedEndpoint(id)).toEqual(original);
            }

            await postModel(
                accountToken,
                `/${id}/update`,
                endpoint("https://old.example.com", "v2"),
            );
            const samePlace = await savedEndpoint(id);
            expect(samePlace.baseUrl).toContain("https://old.example.com/v2");
            expect(samePlace.token).toBe(original.token);

            await postModel(accountToken, `/${id}/update`, {
                ...endpoint("https://new.example.com"),
                bearerToken: "new-token",
            });
            const moved = await savedEndpoint(id);
            expect(moved.baseUrl).toContain("https://new.example.com/v1");
            expect(moved.token).toContain("new-token");
        },
    );

    test("making a queued model private keeps its newest token", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const id = (
            await postModel(accountToken, "", {
                name: "queued-move",
                title: "Queued move",
                visibility: "public",
                api: "chat_completions",
                url: "https://old.example.com/v1/chat/completions",
                bearerToken: "old-token",
                promptTextPrice: 0.000002,
            })
        ).id as string;
        await postModel(accountToken, `/${id}/update`, {
            api: "chat_completions",
            url: "https://new.example.com/v1/chat/completions",
            bearerToken: "new-token",
        });
        await postModel(accountToken, `/${id}/update`, {
            visibility: "private",
        });

        const saved = await savedEndpoint(id);
        expect(saved.baseUrl).toContain("https://new.example.com/");
        expect(saved.token).toContain("new-token");
    });

    test("derives image pricing transitions and private visibility", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "image-policy",
            title: "Image policy",
            visibility: "public",
            baseUrl: "https://images.example.com/v1",
            bearerToken: "test-provider-token",
            modality: "image",
            imagePricing: "request",
            inputModalities: ["text", "image"],
            requiredSafetyFeatures: ["sexual", "violence"],
            paidOnly: true,
            perUserRpm: 2.5,
            completionImagePrice: 0.2,
        });
        const published = await publishPendingModel(
            accountToken,
            created.id as string,
        );

        expect(published).toMatchObject({
            modality: "image",
            imagePricing: "request",
            inputModalities: ["text", "image"],
            requiredSafetyFeatures: ["sexual", "violence"],
            paidOnly: true,
            perUserRpm: 2.5,
            completionImagePrice: 0.2,
        });

        const tokenPriced = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            {
                imagePricing: "tokens",
                promptImagePrice: 0.000001,
            },
        );
        expect(tokenPriced).toMatchObject({
            imagePricing: "request",
            promptTextPrice: 0,
            promptImagePrice: 0,
            completionImagePrice: 0.2,
            paidOnly: true,
            requiredSafetyFeatures: ["sexual", "violence"],
            pending: {
                imagePricing: "tokens",
                promptImagePrice: 0.000001,
                completionImagePrice: 0,
            },
        });

        const safetyDisabled = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { requiredSafetyFeatures: [] },
        );
        expect(safetyDisabled.requiredSafetyFeatures).toEqual([]);

        const privateModel = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { visibility: "private" },
        );
        expect(privateModel).toMatchObject({
            visibility: "private",
            inputModalities: ["text", "image"],
            perUserRpm: 2.5,
            paidOnly: true,
            imagePricing: "tokens",
            promptImagePrice: 0.000001,
            completionImagePrice: 0,
        });
    });

    test("keeps fallback writes and candidate discovery aligned", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const cheaper = await postModel(accountToken, "", {
            name: "cheaper-fallback",
            title: "Cheaper fallback",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "test-provider-token",
            promptTextPrice: 0.000001,
        });
        await advancePendingPastDelay(cheaper.id as string);
        const expensive = await postModel(accountToken, "", {
            name: "expensive-fallback",
            title: "Expensive fallback",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "test-provider-token",
            promptTextPrice: 0.000003,
        });
        await publishPendingModel(accountToken, expensive.id as string);
        const cheaperModelId = cheaper.modelId as string;
        const expensiveModelId = expensive.modelId as string;
        const primary = await postModel(accountToken, "", {
            name: "primary-with-fallback",
            title: "Primary with fallback",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "test-provider-token",
            promptTextPrice: 0.000002,
            fallbacks: [cheaperModelId],
        });
        const resaved = await postModel(
            accountToken,
            `/${primary.id as string}/update`,
            { visibility: "public", fallbacks: [cheaperModelId] },
        );
        expect(resaved.pending).toMatchObject({ visibility: "public" });
        const publishedPrimary = await publishPendingModel(
            accountToken,
            primary.id as string,
        );

        expect(publishedPrimary.fallbacks).toEqual([cheaperModelId]);

        const response = await SELF.fetch(
            `${endpointUrl}/${primary.id as string}/fallback-candidates`,
            {
                headers: {
                    Authorization: `Bearer ${accountToken}`,
                },
            },
        );
        expect(response.status, await response.clone().text()).toBe(200);
        const candidates = await response.json<{ data: string[] }>();
        expect(candidates.data).toContain(cheaperModelId);
        expect(candidates.data).not.toContain(expensiveModelId);
        expect(candidates.data).not.toContain(primary.modelId as string);
    });

    test("accepts a Pollinations model as a fallback only when it costs no more", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const textPrices = Object.fromEntries(
            communityEndpointPriceFieldsForModality("text").map((field) => [
                field.key,
                MAX_COMMUNITY_PRICE_PER_TOKEN,
            ]),
        );
        const cheaperPrices = { promptTextPrice: 0.000001 };
        const rejectionAt = (
            prices: Record<string, number>,
            modelId: ModelName,
        ) =>
            staticFallbackRejection(
                {
                    modality: "text",
                    imagePricing: "request",
                    paidOnly: false,
                    prices: communityEndpointPrices(prices),
                },
                getRegistryModelDefinition(modelId),
            );
        // Picked with the shared rule, so no catalog id is hardcoded.
        const target = getModels().find(
            (modelId) =>
                !rejectionAt(textPrices, modelId) &&
                rejectionAt(cheaperPrices, modelId),
        );
        expect(target).toBeDefined();
        const primary = await postModel(accountToken, "", {
            name: "primary-with-static-fallback",
            title: "Primary with a Pollinations fallback",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "test-provider-token",
            ...textPrices,
            fallbacks: [target],
        });
        const published = await publishPendingModel(
            accountToken,
            primary.id as string,
        );
        expect(published.fallbacks).toEqual([target]);
        const response = await SELF.fetch(
            `${endpointUrl}/${primary.id as string}/fallback-candidates`,
            { headers: { Authorization: `Bearer ${accountToken}` } },
        );
        const candidates = await response.json<{ data: string[] }>();
        expect(candidates.data).toContain(target);

        const cheaper = await SELF.fetch(endpointUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({
                name: "cheaper-than-static",
                title: "Cheaper than its fallback",
                visibility: "public",
                api: "chat_completions",
                url: "https://text.example.com/v1/chat/completions",
                bearerToken: "test-provider-token",
                ...cheaperPrices,
                fallbacks: [target],
            }),
        });
        expect(cheaper.status).toBe(400);
        expect(await cheaper.text()).toContain("costs more than this model");
    });

    test("offers and saves a safety model that chats as a text fallback, not one that only moderates", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const qwen = "qwen/qwen3guard-gen-8b";
        const guardrails = "amazon/bedrock-guardrails";
        const model = {
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "test-provider-token",
            paidOnly: true,
            ...Object.fromEntries(
                communityEndpointPriceFieldsForModality("text").map((field) => [
                    field.key,
                    MAX_COMMUNITY_PRICE_PER_TOKEN,
                ]),
            ),
        };
        const primary = await postModel(accountToken, "", {
            ...model,
            name: "primary-with-safety-fallback",
            title: "Primary with a safety fallback",
            fallbacks: [qwen],
        });
        const published = await publishPendingModel(
            accountToken,
            primary.id as string,
        );
        expect(published.fallbacks).toEqual([qwen]);
        const response = await SELF.fetch(
            `${endpointUrl}/${primary.id as string}/fallback-candidates`,
            { headers: { Authorization: `Bearer ${accountToken}` } },
        );
        const candidates = await response.json<{ data: string[] }>();
        expect(candidates.data).toContain(qwen);
        expect(candidates.data).not.toContain(guardrails);

        const rejected = await SELF.fetch(endpointUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({
                ...model,
                name: "primary-with-guardrails-fallback",
                title: "Primary with a Guardrails fallback",
                fallbacks: [guardrails],
            }),
        });
        expect(rejected.status).toBe(400);
        expect(await rejected.text()).toContain(
            "cannot serve this model's text requests",
        );
    });

    test("clears advertised metadata without rewriting payload for listing-only changes", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "text-policy",
            title: "Text policy",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "test-provider-token",
            modality: "text",
            perUserRpm: 3,
            advertised: {
                capabilities: ["tool_calling"],
                contextLength: 32000,
            },
            promptTextPrice: 0.000001,
        });
        await publishPendingModel(accountToken, created.id as string);

        const cleared = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { advertised: {}, perUserRpm: null },
        );
        expect(cleared).toMatchObject({ advertised: {}, perUserRpm: null });

        const db = drizzle(env.DB, { schema });
        const before = await db.query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, created.id as string),
        });
        await postModel(accountToken, `/${created.id as string}/update`, {
            title: "Renamed listing",
        });
        const after = await db.query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, created.id as string),
        });
        expect(after?.payload).toBe(before?.payload);
    });

    test("tests a saved model with its stored token and reports its health", async ({
        accountToken,
        mocks,
    }) => {
        const created = await postModel(accountToken, "", {
            name: "health-check",
            title: "Health check",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "saved-provider-token",
            upstreamModel: "upstream-model",
            modality: "text",
        });
        const id = created.id as string;

        const upstreamCalls: RequestInit[] = [];
        const mockedFetch = globalThis.fetch;
        vi.stubGlobal(
            "fetch",
            (input: RequestInfo | URL, init?: RequestInit) => {
                const url = input instanceof Request ? input.url : input;
                if (new URL(url).host !== "text.example.com") {
                    return mockedFetch(input, init);
                }
                upstreamCalls.push(init ?? {});
                return Promise.resolve(
                    Response.json({
                        choices: [{ message: { content: "OK" } }],
                        usage: {
                            prompt_tokens: 2,
                            completion_tokens: 1,
                            total_tokens: 3,
                        },
                    }),
                );
            },
        );
        const tested = await postModel(accountToken, `/${id}/test`, {});
        vi.unstubAllGlobals();
        expect(tested).toMatchObject({ ok: true, streaming: false });
        expect(
            new Headers(upstreamCalls[0]?.headers).get("Authorization"),
        ).toBe("Bearer saved-provider-token");
        expect(JSON.parse(String(upstreamCalls[0]?.body))).toMatchObject({
            model: "upstream-model",
        });

        await mocks.enable("tinybird");
        const daysAgo = (days: number) =>
            new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
        const row = {
            status: 0,
            code: "",
            host: "",
            counted: 0,
            from_pollinations: 0,
            from_owner: 0,
            message: "",
        };
        mocks.tinybird.state.modelHealthResponse = [
            {
                ...row,
                day: daysAgo(0),
                failure_group: 0,
                succeeded: 15,
                failed: 4,
                last_at: "2026-10-15 17:06:15",
            },
            {
                ...row,
                day: "1970-01-01",
                failure_group: 1,
                status: 502,
                code: "upstream_error",
                host: "text.example.com",
                succeeded: 0,
                failed: 4,
                counted: 1,
                from_pollinations: 2,
                last_at: "2026-10-15 17:06:15",
                message: "402 Payment Required",
            },
            {
                ...row,
                day: "1970-01-01",
                failure_group: 1,
                status: 400,
                code: "invalid_image_url",
                host: "caller-media.example.net",
                counted: 2,
                last_at: "2026-10-15 16:00:00",
                message:
                    "Bad image https://caller-media.example.net/secret.png",
            },
            {
                ...row,
                day: "1970-01-01",
                failure_group: 1,
                status: 402,
                code: "INSUFFICIENT_BALANCE",
                counted: 7,
                last_at: "2026-10-15 15:00:00",
                message: "Your paid balance has $0.0042.",
            },
            {
                ...row,
                day: "1970-01-01",
                failure_group: 1,
                status: 400,
                code: "provider_echo_prompt_secret",
                counted: 1,
                last_at: "2026-10-15 13:00:00",
                message: "Prompt 'my secret plan' rejected",
            },
            {
                ...row,
                day: "1970-01-01",
                failure_group: 1,
                status: 400,
                code: "another_provider_code",
                counted: 2,
                last_at: "2026-10-15 12:00:00",
                message: "",
            },
            {
                ...row,
                day: "1970-01-01",
                failure_group: 1,
                status: 429,
                code: "CONCURRENCY_LIMIT",
                counted: 0,
                last_at: "2026-10-15 14:00:00",
                message: "Retried",
            },
        ];
        const health = await SELF.fetch(`${endpointUrl}/${id}/health`, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        expect(health.status).toBe(200);
        const text = await health.text();
        const body = JSON.parse(text) as {
            days: { day: string; succeeded: number; failed: number }[];
            failures: unknown[];
            refusals: unknown[];
            runs: unknown[];
        };
        expect(body.runs).toEqual([]);
        // 4xx are refusals by status and Gen's own code, most common first;
        // retried ones are left out and unknown codes merge into OTHER. The
        // caller's host and messages never reach the owner.
        expect(body.refusals).toEqual([
            {
                status: 402,
                code: "INSUFFICIENT_BALANCE",
                refused: 7,
                lastAt: "2026-10-15T15:00:00.000Z",
            },
            {
                status: 400,
                code: "OTHER",
                refused: 3,
                lastAt: "2026-10-15T13:00:00.000Z",
            },
            {
                status: 400,
                code: "invalid_image_url",
                refused: 2,
                lastAt: "2026-10-15T16:00:00.000Z",
            },
        ]);
        for (const leak of [
            "caller-media",
            "$0.0042",
            "my secret plan",
            "provider_echo_prompt_secret",
        ]) {
            expect(text).not.toContain(leak);
        }
        expect(mocks.tinybird.state.pipeCalls.at(-1)?.query).toMatchObject({
            model: created.modelId,
        });
        expect(body.days.map((day) => day.day)).toEqual(
            [6, 5, 4, 3, 2, 1, 0].map(daysAgo),
        );
        expect(body.days.at(-1)).toEqual({
            day: daysAgo(0),
            succeeded: 15,
            failed: 4,
        });
        expect(body.days[0]).toMatchObject({ succeeded: 0, failed: 0 });
        expect(body.failures).toEqual([
            {
                status: 502,
                code: "upstream_error",
                host: "text.example.com",
                failures: 4,
                counted: 1,
                fromPollinations: 2,
                fromOwner: 0,
                lastAt: "2026-10-15T17:06:15.000Z",
                message: "402 Payment Required",
            },
        ]);

        const missing = await SELF.fetch(`${endpointUrl}/missing/health`, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        expect(missing.status).toBe(404);
    });

    test("adds the owner's own runs to an agent's health", async ({
        accountToken,
        mocks,
    }) => {
        const created = await postModel(accountToken, "/endpoint-agents", {
            name: "runs-agent",
            title: "Runs agent",
            api: "responses",
            url: "https://agent.example.com/v1/responses",
        });
        await mocks.enable("tinybird");
        mocks.tinybird.state.modelRunsResponse = [
            {
                run_id: "run-1",
                started_at: "2026-10-16 08:45:15",
                status: 502,
                duration_ms: 4000,
                key_name: "undefined",
                cost: 0.0021,
                model_calls: 2,
                tool_calls: 1,
                failed_calls: 1,
                error: "MCP server computer failed",
            },
        ];
        const health = await SELF.fetch(`${endpointUrl}/${created.id}/health`, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        expect(health.status).toBe(200);
        expect(((await health.json()) as { runs: unknown[] }).runs).toEqual([
            {
                id: "run-1",
                startedAt: "2026-10-16T08:45:15.000Z",
                status: 502,
                durationMs: 4000,
                keyName: "",
                cost: 0.0021,
                modelCalls: 2,
                toolCalls: 1,
                failedCalls: 1,
                error: "MCP server computer failed",
            },
        ]);
        const runsCall = mocks.tinybird.state.pipeCalls.find((call) =>
            call.url.includes("my_model_runs"),
        );
        expect(runsCall?.query).toMatchObject({ model: created.modelId });
        expect(runsCall?.query.owner_user_id).toBeTruthy();
    });
});
