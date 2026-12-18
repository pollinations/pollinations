import { env, SELF } from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { describe, expect } from "vitest";
import { createApiKeyViaApi, test } from "./fixtures.ts";

describe("GET /api/account/key/usage", () => {
    test("forwards the calling key's id to the usage pipe (no scope needed)", async ({
        accountToken,
        mocks,
    }) => {
        await mocks.enable("tinybird");

        const created = await createApiKeyViaApi(accountToken, {
            name: "my-key",
        });
        const myKeyId = created.id;

        mocks.tinybird.state.usageResponse = [
            {
                cursor_event_id: "event-1",
                timestamp: "2026-04-14 12:10:00",
                type: "generate.text",
                model: "openai/gpt-5-nano",
                api_key_id: myKeyId,
                api_key: "my-key",
                api_key_type: "secret",
                meter_source: "tier",
                input_text_tokens: 10,
                input_cached_tokens: 0,
                input_audio_tokens: 0,
                input_audio_seconds: 0,
                input_image_tokens: 0,
                output_text_tokens: 20,
                output_reasoning_tokens: 0,
                output_audio_tokens: 0,
                output_audio_seconds: 0,
                output_image_tokens: 0,
                output_video_seconds: 0,
                cost_usd: 0.001,
                response_time_ms: 100,
            },
        ];

        const res = await SELF.fetch(
            "http://localhost:3000/api/account/key/usage",
            { headers: { Authorization: `Bearer ${created.key}` } },
        );
        expect(res.status).toBe(200);
        const data = (await res.json()) as {
            usage: Array<Record<string, unknown>>;
            count: number;
        };
        expect(data.count).toBe(1);

        const calls = mocks.tinybird.state.pipeCalls.filter((call) =>
            call.url.includes("activity_usage_transactions.json"),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].query.api_key_ids).toBe(myKeyId);
        expect(calls[0].query.parent_request_id).toBeUndefined();
    });

    test("limits an agent run to the calls of its own run", async ({
        accountToken,
        mocks,
    }) => {
        await mocks.enable("tinybird");
        const created = await createApiKeyViaApi(accountToken, {
            name: "agent-parent",
        });
        const parentRequestId = crypto.randomUUID();
        const token = await signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: created.id,
            parentRequestId,
        });
        const res = await SELF.fetch(
            "http://localhost:3000/api/account/key/usage",
            { headers: { Authorization: `Bearer ${token}` } },
        );
        expect(res.status).toBe(200);
        expect(mocks.tinybird.state.pipeCalls.at(-1)?.query).toMatchObject({
            api_key_ids: created.id,
            parent_request_id: parentRequestId,
        });
    });

    test("returns 401 without an API key", async ({ accountToken }) => {
        const res = await SELF.fetch(
            "http://localhost:3000/api/account/key/usage",
            {
                headers: {
                    Authorization: `Bearer ${accountToken}`,
                },
            },
        );
        expect(res.status).toBe(401);
    });

    test("uses local period bounds without changing UTC cursors", async ({
        accountToken,
        mocks,
    }) => {
        await mocks.enable("tinybird");
        const created = await createApiKeyViaApi(accountToken, {
            name: "local-time-key",
        });
        const query = new URLSearchParams({
            granularity: "day",
            period: "2026-03-29",
            timezone: "Europe/Berlin",
            before: "2026-03-29T03:30:00+02:00",
            before_event_id: "event-1",
        });
        const response = await SELF.fetch(
            `http://localhost:3000/api/account/key/usage?${query}`,
            { headers: { Authorization: `Bearer ${created.key}` } },
        );
        expect(response.status).toBe(200);
        expect(mocks.tinybird.state.pipeCalls.at(-1)?.query).toMatchObject({
            api_key_ids: created.id,
            timezone: "Europe/Berlin",
            since: "2026-03-29 00:00:00",
            until: "2026-03-30 00:00:00",
            before: "2026-03-29 01:30:00",
            before_event_id: "event-1",
        });
    });
});
