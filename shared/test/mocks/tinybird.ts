import { Hono } from "hono";
import type { TinybirdEvent } from "../../schemas/generation-event.ts";
import { createHonoMockHandler, type MockAPI } from "./fetch.ts";

type TinybirdGenerationEvent = Omit<
    TinybirdEvent,
    | "eventStatus"
    | "tinybirdDeliveryAttempts"
    | "tinybirdDeliveredAt"
    | "createdAt"
    | "updatedAt"
    | "tokenCountPromptImage"
    | "tokenCountCompletionImage"
> & {
    tokenCountPromptImage?: number;
    tokenCountCompletionImage?: number;
    usagePromptImageUnits: number;
    usageCompletionImageUnits: number;
};

type UsageRow = Record<string, unknown>;

type PipeCall = {
    url: string;
    query: Record<string, string>;
};

export type MockTinybirdState = {
    events: TinybirdGenerationEvent[];
    errorEvents: Record<string, unknown>[];
    referralEvents: Record<string, unknown>[];
    productEvents: Record<string, unknown>[];
    stripeEvents: Record<string, unknown>[];
    questRewardEvents: Record<string, unknown>[];
    dailyResponse: UsageRow[];
    usageResponse: UsageRow[];
    earningsResponse: UsageRow[];
    earningsTransactionsResponse: UsageRow[];
    appDirectoryResponse: UsageRow[];
    appUsageResponse: UsageRow[];
    modelModalitiesResponse: UsageRow[];
    agentUsageResponse: UsageRow[];
    modelHealthResponse: UsageRow[];
    modelRunsResponse: UsageRow[];
    routeHealthResponse: UsageRow[];
    questBoardRowsResponse: UsageRow[];
    pipeCalls: PipeCall[];
};

export function createMockTinybird(): MockAPI<MockTinybirdState> {
    const state: MockTinybirdState = {
        events: [],
        errorEvents: [],
        referralEvents: [],
        productEvents: [],
        stripeEvents: [],
        questRewardEvents: [],
        dailyResponse: [],
        usageResponse: [],
        earningsResponse: [],
        earningsTransactionsResponse: [],
        appDirectoryResponse: [],
        appUsageResponse: [],
        modelModalitiesResponse: [],
        agentUsageResponse: [],
        modelHealthResponse: [],
        modelRunsResponse: [],
        routeHealthResponse: [],
        questBoardRowsResponse: [],
        pipeCalls: [],
    };

    const tinybirdAPI = new Hono()
        .post("/v0/events", async (c) => {
            const eventName = c.req.query("name");
            const body = await c.req.text();

            if (eventName === "generation_event_v2") {
                const events = parseNdjson<TinybirdGenerationEvent>(body);
                if (
                    events.find((event) =>
                        event.id.includes("simulate_tinybird_error"),
                    )
                ) {
                    throw new Error(
                        "Failed to ingest mock tinybird events: simulated error",
                    );
                }
                state.events.push(...events);
                return c.json(
                    { successful_rows: events.length, quarantined_rows: 0 },
                    200,
                );
            }

            const rows = parseNdjson<Record<string, unknown>>(body);

            if (eventName === "quest_reward") {
                const rejected = rows.filter((row) =>
                    String(row.id).includes("simulate_tinybird_error"),
                ).length;
                if (rejected === 0) state.questRewardEvents.push(...rows);
                return c.json(
                    {
                        successful_rows: rows.length - rejected,
                        quarantined_rows: rejected,
                    },
                    200,
                );
            }

            if (eventName === "error_event") {
                state.errorEvents.push(...rows);
            } else if (eventName === "referral_event") {
                state.referralEvents.push(...rows);
            } else if (eventName === "stripe_event") {
                state.stripeEvents.push(...rows);
            } else if (eventName === "product_event") {
                state.productEvents.push(...rows);
            }

            return c.json(
                { successful_rows: rows.length, quarantined_rows: 0 },
                200,
            );
        })
        .get("/v0/pipes/activity_usage_transactions.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.usageResponse }, 200);
        })
        .get("/v0/pipes/activity_usage_chart.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.dailyResponse }, 200);
        })
        .get("/v0/pipes/activity_earnings_chart.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.earningsResponse }, 200);
        })
        .get("/v0/pipes/activity_earnings_transactions.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.earningsTransactionsResponse }, 200);
        })
        .get("/v0/pipes/app_directory_public.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.appDirectoryResponse }, 200);
        })
        .get("/v0/pipes/quest_app_usage.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.appUsageResponse }, 200);
        })
        .get("/v0/pipes/quest_model_modalities.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.modelModalitiesResponse }, 200);
        })
        .get("/v0/pipes/quest_agent_usage.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.agentUsageResponse }, 200);
        })
        .get("/v0/pipes/my_model_health.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.modelHealthResponse }, 200);
        })
        .get("/v0/pipes/my_model_runs.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.modelRunsResponse }, 200);
        })
        .get("/v0/pipes/model_route_health.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.routeHealthResponse }, 200);
        })
        .get("/v0/pipes/generation_event_recorded.json", (c) => {
            const { event_id, start_time } = c.req.query();
            const recorded = state.events.some(
                ({ id, startTime }) =>
                    id === event_id &&
                    Math.floor(new Date(startTime).getTime() / 1000) ===
                        Number(start_time),
            );
            return c.json({ data: [{ recorded: Number(recorded) }] }, 200);
        })
        .get("/v0/pipes/quest_board_rows.json", (c) => {
            state.pipeCalls.push({ url: c.req.url, query: c.req.query() });
            return c.json({ data: state.questBoardRowsResponse }, 200);
        })
        .post("/v0/datasources/:datasource/delete", (c) => {
            return c.json({ delete_id: "mock-delete" }, 200);
        });

    const handlerMap = {
        "localhost:7181": createHonoMockHandler(tinybirdAPI),
        // The D1→Tinybird sync service uses a hardcoded base URL, so the
        // real host must be intercepted too or tests hit live Tinybird.
        "api.europe-west2.gcp.tinybird.co": createHonoMockHandler(tinybirdAPI),
    };

    const reset = () => {
        state.events = [];
        state.errorEvents = [];
        state.referralEvents = [];
        state.productEvents = [];
        state.stripeEvents = [];
        state.questRewardEvents = [];
        state.dailyResponse = [];
        state.usageResponse = [];
        state.earningsResponse = [];
        state.earningsTransactionsResponse = [];
        state.appDirectoryResponse = [];
        state.appUsageResponse = [];
        state.modelModalitiesResponse = [];
        state.agentUsageResponse = [];
        state.modelHealthResponse = [];
        state.modelRunsResponse = [];
        state.routeHealthResponse = [];
        state.questBoardRowsResponse = [];
        state.pipeCalls = [];
    };

    return { state, reset, handlerMap };
}

function parseNdjson<T>(input: string): T[] {
    return input
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as T);
}
