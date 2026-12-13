import { env, SELF } from "cloudflare:test";
import {
    COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
    effectiveCommunityEndpointVisibility,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect } from "vitest";
import {
    enforceCommunityModelHealth,
    NO_SUCCESS_GRACE_MS,
} from "@/services/community-model-health.ts";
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

describe("community endpoint 3-hour price-change delay", () => {
    test("uses a 3-hour delay", () => {
        expect(COMMUNITY_ENDPOINT_CHANGE_DELAY_MS).toBe(3 * 60 * 60 * 1000);
    });

    test("first public model creation is queued for 3 hours", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "first-price-model",
            title: "First price model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000002,
        });

        expect(created).toMatchObject({
            visibility: "private",
            promptTextPrice: 0.000002,
            pending: {
                visibility: "public",
                promptTextPrice: 0.000002,
            },
        });

        await advancePendingPastDelay(created.id as string);
        const [queued] = await drizzle(env.DB)
            .select()
            .from(schema.communityEndpoint)
            .where(eq(schema.communityEndpoint.id, created.id as string));
        expect(
            effectiveCommunityEndpointVisibility(
                queued.visibility,
                queued.pendingVisibility,
                queued.pendingAt,
            ),
        ).toBe("public");

        const published = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            {},
        );
        expect(published).toMatchObject({
            visibility: "public",
            promptTextPrice: 0.000002,
            pending: null,
        });
    });

    test("deleting and recreating a public model starts a new delay", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const input = {
            name: "recreated-model",
            title: "Recreated model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000002,
        };
        const created = await postModel(accountToken, "", input);
        await publishPendingModel(accountToken, created.id as string);

        const deleted = await SELF.fetch(
            `${endpointUrl}/${created.id as string}`,
            {
                method: "DELETE",
                headers: {
                    Authorization: `Bearer ${accountToken}`,
                },
            },
        );
        expect(deleted.status, await deleted.clone().text()).toBe(200);

        const recreated = await postModel(accountToken, "", input);
        expect(recreated).toMatchObject({
            visibility: "private",
            promptTextPrice: 0.000002,
            pending: {
                visibility: "public",
                promptTextPrice: 0.000002,
            },
        });
    });

    test("price change on a public model is queued for 3 hours", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "queued-price-model",
            title: "Queued price model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000001,
        });
        await publishPendingModel(accountToken, created.id as string);

        const updated = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { promptTextPrice: 0.000003 },
        );

        // Current price is unchanged; pending shows the new price.
        expect(updated).toMatchObject({ promptTextPrice: 0.000001 });
        expect(updated.pending).toMatchObject({ promptTextPrice: 0.000003 });
        expect(
            typeof (updated.pending as Record<string, unknown>).effectiveAt,
        ).toBe("string");
        expect(
            (updated.pending as Record<string, unknown>).visibility,
        ).toBeUndefined();
    });

    test("pending price becomes effective after the deadline", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "effective-price-model",
            title: "Effective price model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000001,
        });
        await publishPendingModel(accountToken, created.id as string);

        await postModel(accountToken, `/${created.id as string}/update`, {
            promptTextPrice: 0.000003,
        });

        await advancePendingPastDelay(created.id as string);

        // Read the model list; the effective price should now reflect the pending change.
        const listResponse = await SELF.fetch(endpointUrl, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        const list = await listResponse.json<{
            data: Record<string, unknown>[];
        }>();
        const row = list.data.find((m) => m.id === created.id);

        expect(row).toMatchObject({
            promptTextPrice: 0.000003,
            pending: null,
        });
    });

    test("a model saved above a cap can only be lowered or made private", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "over-cap-model",
            title: "Over cap model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000001,
        });
        const id = created.id as string;
        await publishPendingModel(accountToken, id);
        // Saved before the caps existed.
        await env.DB.prepare(
            "UPDATE community_endpoint SET payload = json_set(payload, '$.prices.promptTextPrice', 0.000005) WHERE id = ?",
        )
            .bind(id)
            .run();

        const retitled = await SELF.fetch(`${endpointUrl}/${id}/update`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ title: "Renamed" }),
        });
        expect(retitled.status).toBe(400);
        expect(await retitled.text()).toContain("$4 per 1M tokens");

        const lowered = await postModel(accountToken, `/${id}/update`, {
            promptTextPrice: 0.000004,
        });
        expect(lowered).toMatchObject({ promptTextPrice: 0.000005 });
        expect(lowered.pending).toMatchObject({ promptTextPrice: 0.000004 });

        const hidden = await postModel(accountToken, `/${id}/update`, {
            visibility: "private",
        });
        expect(hidden).toMatchObject({ visibility: "private" });
    });

    test("a private model may be priced above a cap until it is published", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "private-over-cap",
            title: "Private over cap",
            visibility: "private",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000005,
        });
        const published = await SELF.fetch(
            `${endpointUrl}/${created.id as string}/update`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({ visibility: "public" }),
            },
        );
        expect(published.status).toBe(400);
    });

    test("paidOnly change on a public model is queued", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "paid-only-model",
            title: "PaidOnly model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            paidOnly: false,
        });
        await publishPendingModel(accountToken, created.id as string);

        const updated = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { paidOnly: true },
        );

        expect(updated).toMatchObject({ paidOnly: false });
        expect((updated.pending as Record<string, unknown>).paidOnly).toBe(
            true,
        );
    });

    test("private-to-public transition is queued for 3 hours", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "visibility-pending-model",
            title: "Visibility pending model",
            visibility: "private",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
        });

        const published = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { visibility: "public", promptTextPrice: 0.000001 },
        );

        // Still private; pending will make it public.
        expect(published).toMatchObject({ visibility: "private" });
        expect(published.pending).toMatchObject({
            visibility: "public",
            promptTextPrice: 0.000001,
        });
    });

    test("visibility becomes public after the deadline", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "visibility-fires-model",
            title: "Visibility fires model",
            visibility: "private",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
        });

        await postModel(accountToken, `/${created.id as string}/update`, {
            visibility: "public",
        });

        await advancePendingPastDelay(created.id as string);

        const listResponse = await SELF.fetch(endpointUrl, {
            headers: { Authorization: `Bearer ${accountToken}` },
        });
        const list = await listResponse.json<{
            data: Record<string, unknown>[];
        }>();
        const row = list.data.find((m) => m.id === created.id);

        expect(row).toMatchObject({
            visibility: "public",
            pending: null,
        });
    });

    test("only explicit private agent updates cancel queued publication", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const agentsUrl = "http://localhost:3000/api/account/agents";
        const headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accountToken}`,
        };
        const config = {
            systemPrompt: "Answer briefly.",
            baseModel: "openai",
        };
        const createdResponse = await SELF.fetch(agentsUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({
                ...config,
                name: "cancel-prompt-publication",
                title: "Prompt agent",
            }),
        });
        expect(createdResponse.status).toBe(200);
        const { id } = await createdResponse.json<{ id: string }>();
        const queued = await postModel(accountToken, `/${id}/update`, {
            visibility: "public",
        });
        expect(queued).toMatchObject({
            visibility: "private",
            pending: { visibility: "public" },
        });
        const db = drizzle(env.DB, { schema });
        const before = await db.query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, id),
        });

        const editedResponse = await SELF.fetch(`${agentsUrl}/${id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...config, title: "Renamed prompt agent" }),
        });
        expect(editedResponse.status).toBe(200);
        await editedResponse.text();
        const edited = await db.query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, id),
        });
        expect(edited?.pendingVisibility).toBe("public");
        expect(edited?.pendingAt).toEqual(before?.pendingAt);

        const privateResponse = await SELF.fetch(`${agentsUrl}/${id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...config, visibility: "private" }),
        });
        expect(privateResponse.status).toBe(200);
        expect(await privateResponse.json()).toMatchObject({
            visibility: "private",
        });
        const cancelled = await db.query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, id),
        });
        if (!cancelled) throw new Error("Agent not found");
        expect(cancelled).toMatchObject({
            visibility: "private",
            pendingVisibility: null,
            pendingAt: null,
        });
        expect(
            effectiveCommunityEndpointVisibility(
                cancelled.visibility,
                cancelled.pendingVisibility,
                cancelled.pendingAt,
                Date.now() + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS + 1000,
            ),
        ).toBe("private");
    });

    test("prompt agent updates keep fields that are left out", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const agentsUrl = "http://localhost:3000/api/account/agents";
        const headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accountToken}`,
        };
        const createdResponse = await SELF.fetch(agentsUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({
                systemPrompt: "Answer briefly.",
                baseModel: "openai",
                mcpServers: ["pollinations"],
                name: "partial-update-agent",
                title: "Prompt agent",
            }),
        });
        expect(createdResponse.status).toBe(200);
        const { id } = await createdResponse.json<{ id: string }>();

        const promptResponse = await SELF.fetch(`${agentsUrl}/${id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ systemPrompt: "Answer in detail." }),
        });
        expect(promptResponse.status).toBe(200);
        await promptResponse.text();
        const titleResponse = await SELF.fetch(`${agentsUrl}/${id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ title: "Renamed" }),
        });
        expect(titleResponse.status).toBe(200);
        expect(await titleResponse.json()).toMatchObject({
            name: "partial-update-agent",
            title: "Renamed",
            systemPrompt: "Answer in detail.",
            baseModel: "openai",
            mcpServers: ["pollinations"],
        });
    });

    test("public-to-private is immediate and preserves public settings", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const target = await postModel(accountToken, "", {
            name: "private-fallback-target",
            title: "Private fallback target",
            visibility: "private",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
        });
        const created = await postModel(accountToken, "", {
            name: "private-immediate-model",
            title: "Private immediate model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000002,
            paidOnly: true,
            fallbacks: [target.modelId],
        });
        await publishPendingModel(accountToken, created.id as string);

        // Queue a price change.
        await postModel(accountToken, `/${created.id as string}/update`, {
            promptTextPrice: 0.000004,
        });

        // Going private adopts the queued price and clears the delay.
        const privateModel = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { visibility: "private" },
        );

        expect(privateModel).toMatchObject({
            visibility: "private",
            pending: null,
            promptTextPrice: 0.000004,
            paidOnly: true,
            fallbacks: [target.modelId],
        });

        const db = drizzle(env.DB, { schema });
        const row = await db.query.communityEndpoint.findFirst({
            where: eq(schema.communityEndpoint.id, created.id as string),
        });
        expect(row?.pendingPayload).toBeNull();
        expect(row?.pendingAt).toBeNull();
    });

    test("manual hiding is no longer accepted", async ({ accountToken }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "relisted-model",
            title: "Relisted model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
        });
        const id = created.id as string;
        await publishPendingModel(accountToken, id);
        const response = await SELF.fetch(`${endpointUrl}/${id}/update`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ hidden: false }),
        });
        expect(response.status).toBe(400);
    });

    test("price change during pending publication restarts the delay", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "dual-pending-model",
            title: "Dual pending model",
            visibility: "private",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
        });

        // Request to go public — queues visibility change.
        await postModel(accountToken, `/${created.id as string}/update`, {
            visibility: "public",
        });
        const previousPendingAt = new Date(Date.now() - 60 * 60 * 1000);
        await drizzle(env.DB)
            .update(schema.communityEndpoint)
            .set({ pendingAt: previousPendingAt })
            .where(eq(schema.communityEndpoint.id, created.id as string));

        const priceUpdated = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { promptTextPrice: 0.000004 },
        );

        // Private model displays 0 prices.
        expect(priceUpdated).toMatchObject({
            promptTextPrice: 0,
            visibility: "private",
        });
        // Pending visibility is preserved; new price is staged for when it fires.
        expect(
            (priceUpdated.pending as Record<string, unknown>).visibility,
        ).toBe("public");
        expect(
            (priceUpdated.pending as Record<string, unknown>).promptTextPrice,
        ).toBe(0.000004);
        expect(
            Date.parse(
                (priceUpdated.pending as Record<string, string>).effectiveAt,
            ),
        ).toBeGreaterThan(
            previousPendingAt.getTime() + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
        );
    });

    test("non-pricing updates are immediate without clearing a pending price", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name: "non-price-update-model",
            title: "Non price update model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000001,
        });
        await publishPendingModel(accountToken, created.id as string);

        const queued = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            { promptTextPrice: 0.000003 },
        );
        const effectiveAt = (queued.pending as Record<string, unknown>)
            .effectiveAt;

        const updated = await postModel(
            accountToken,
            `/${created.id as string}/update`,
            {
                title: "Renamed model",
                perUserRpm: 5,
                api: "responses",
                url: "https://text.example.com/custom/infer?version=1",
            },
        );

        expect(updated).toMatchObject({
            title: "Renamed model",
            perUserRpm: 5,
            promptTextPrice: 0.000001,
            api: "responses",
            url: "https://text.example.com/custom/infer?version=1",
        });
        expect(updated.pending).toMatchObject({
            effectiveAt,
            promptTextPrice: 0.000003,
        });
        const published = await publishPendingModel(
            accountToken,
            created.id as string,
        );
        expect(published).toMatchObject({
            api: "responses",
            url: "https://text.example.com/custom/infer?version=1",
            promptTextPrice: 0.000003,
            pending: null,
        });
    });

    test("public endpoint-agent creation uses the same delay", async ({
        accountToken,
    }) => {
        await approveCommunityModels();
        const created = await postModel(accountToken, "/endpoint-agents", {
            name: "pending-endpoint-agent",
            title: "Pending endpoint agent",
            api: "chat_completions",
            url: "https://agent.example.com/v1/chat/completions",
            visibility: "public",
        });

        expect(created).toMatchObject({
            type: "endpoint_agent",
            visibility: "private",
            pending: { visibility: "public" },
        });
    });

    // A public model, published and last edited 8 days ago, whose calls
    // over the week all failed, and a reader of its My Models entry.
    async function deadPublicModel(
        accountToken: string,
        mocks: { enable: (name: "tinybird") => Promise<void> } & {
            tinybird: { state: { routeHealthResponse: unknown[] } };
        },
        name: string,
        edit: (id: string) => Promise<void> = async () => {},
    ) {
        await approveCommunityModels();
        const created = await postModel(accountToken, "", {
            name,
            title: "No success model",
            visibility: "public",
            api: "chat_completions",
            url: "https://text.example.com/v1/chat/completions",
            bearerToken: "tok",
            promptTextPrice: 0.000002,
        });
        const id = created.id as string;
        await publishPendingModel(accountToken, id);
        await edit(id);
        // Raw SQL: Drizzle would stamp updated_at with now.
        await env.DB.prepare(
            "UPDATE community_endpoint SET updated_at = ? WHERE id = ?",
        )
            .bind(Math.floor((Date.now() - 8 * 86_400_000) / 1000), id)
            .run();
        await mocks.enable("tinybird");
        mocks.tinybird.state.routeHealthResponse = [
            {
                model: created.modelId,
                event_type: "generate.text",
                is_rollup: 1,
                status_2xx: 0,
                errors_5xx: 50,
            },
        ];
        const read = async () => {
            const response = await SELF.fetch(endpointUrl, {
                headers: { Authorization: `Bearer ${accountToken}` },
            });
            const list = await response.json<{
                data: Record<string, unknown>[];
            }>();
            return list.data.find((m) => m.id === id);
        };
        return { id, read };
    }

    test("a public model with no successful calls is warned, made private, and can be published again", async ({
        accountToken,
        mocks,
    }) => {
        const { id, read } = await deadPublicModel(
            accountToken,
            mocks,
            "no-success-model",
            async (id) => {
                // A queued price change, then a new credential: going private
                // applies the price and keeps the new credential.
                await postModel(accountToken, `/${id}/update`, {
                    promptTextPrice: 0.000004,
                });
                await postModel(accountToken, `/${id}/update`, {
                    bearerToken: "tok-2",
                });
            },
        );
        const db = drizzle(env.DB, { schema });
        const stored = async () =>
            db.query.communityEndpoint.findFirst({
                where: eq(schema.communityEndpoint.id, id),
            });
        const ciphertext = (payload?: string | null) =>
            JSON.parse(payload ?? "{}").bearerTokenCiphertext;
        const before = await stored();
        expect(ciphertext(before?.payload)).not.toBe(
            ciphertext(before?.pendingPayload),
        );

        const warnedAt = Date.now();
        await enforceCommunityModelHealth(env, warnedAt);
        expect(await read()).toMatchObject({
            visibility: "public",
            noSuccess: {
                since: new Date(
                    Math.floor(warnedAt / 1000) * 1000,
                ).toISOString(),
            },
        });

        await enforceCommunityModelHealth(env, warnedAt + NO_SUCCESS_GRACE_MS);
        expect(await read()).toMatchObject({
            visibility: "private",
            pending: null,
            promptTextPrice: 0.000004,
            noSuccess: { since: expect.any(String) },
        });
        expect(ciphertext((await stored())?.payload)).toBe(
            ciphertext(before?.payload),
        );

        const republished = await postModel(accountToken, `/${id}/update`, {
            visibility: "public",
        });
        expect(republished).toMatchObject({
            visibility: "private",
            pending: { visibility: "public" },
            noSuccess: null,
        });
    });

    test("a no-success warning waits for a week of public time and ends on a rename", async ({
        accountToken,
        mocks,
    }) => {
        const { id, read } = await deadPublicModel(
            accountToken,
            mocks,
            "renamed-no-success-model",
        );
        await enforceCommunityModelHealth(env, Date.now());
        expect(await read()).toMatchObject({
            noSuccess: { since: expect.any(String) },
        });
        const renamed = await postModel(accountToken, `/${id}/update`, {
            name: "renamed-no-success-model-2",
        });
        expect(renamed).toMatchObject({ noSuccess: null });
        // Renamed just now: its week starts over.
        await enforceCommunityModelHealth(env, Date.now());
        expect(await read()).toMatchObject({ noSuccess: null });
    });
});
