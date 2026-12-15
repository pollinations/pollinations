import { describe, expectTypeOf, it } from "vitest";
import { Pollinations } from "./client.js";
import { getDailyUsage, getUsage } from "./helpers.js";
import type {
    DailyUsageOptions,
    DailyUsageResponse,
    UsageOptions,
    UsageResponse,
} from "./types.js";

describe("usage export return types", () => {
    const client = new Pollinations({
        apiKey: "test-key",
        baseUrl: "https://example.test",
    });
    const dynamicUsage = { format: "csv" } as UsageOptions;
    const dynamicDailyUsage = { format: "json" } as DailyUsageOptions;

    it("keeps static and omitted usage formats precise", () => {
        expectTypeOf(() => client.accountUsage()).returns.toEqualTypeOf<
            Promise<UsageResponse>
        >();
        expectTypeOf(() =>
            client.accountUsage({ days: 7 }),
        ).returns.toEqualTypeOf<Promise<UsageResponse>>();
        expectTypeOf(() =>
            client.accountUsage({ format: "json" }),
        ).returns.toEqualTypeOf<Promise<UsageResponse>>();
        expectTypeOf(() =>
            client.accountUsage({ format: "csv" }),
        ).returns.toEqualTypeOf<Promise<string>>();
    });

    it("types dynamically selected usage formats as a union", () => {
        expectTypeOf(() =>
            client.accountUsage(dynamicUsage),
        ).returns.toEqualTypeOf<Promise<UsageResponse | string>>();
        expectTypeOf(() =>
            client.accountUsage({
                format: Math.random() > 0.5 ? "json" : "csv",
            }),
        ).returns.toEqualTypeOf<Promise<UsageResponse | string>>();
    });

    it("keeps daily usage formats precise and dynamic formats a union", () => {
        expectTypeOf(() => client.accountUsageDaily()).returns.toEqualTypeOf<
            Promise<DailyUsageResponse>
        >();
        expectTypeOf(() =>
            client.accountUsageDaily({ format: "json" }),
        ).returns.toEqualTypeOf<Promise<DailyUsageResponse>>();
        expectTypeOf(() =>
            client.accountUsageDaily({ format: "csv" }),
        ).returns.toEqualTypeOf<Promise<string>>();
        expectTypeOf(() =>
            client.accountUsageDaily(dynamicDailyUsage),
        ).returns.toEqualTypeOf<Promise<DailyUsageResponse | string>>();
    });

    it("types the helper functions the same way", () => {
        expectTypeOf(() => getUsage()).returns.toEqualTypeOf<
            Promise<UsageResponse>
        >();
        expectTypeOf(() => getUsage({ format: "json" })).returns.toEqualTypeOf<
            Promise<UsageResponse>
        >();
        expectTypeOf(() => getUsage({ format: "csv" })).returns.toEqualTypeOf<
            Promise<string>
        >();
        expectTypeOf(() => getUsage(dynamicUsage)).returns.toEqualTypeOf<
            Promise<UsageResponse | string>
        >();

        expectTypeOf(() => getDailyUsage()).returns.toEqualTypeOf<
            Promise<DailyUsageResponse>
        >();
        expectTypeOf(() =>
            getDailyUsage({ format: "json" }),
        ).returns.toEqualTypeOf<Promise<DailyUsageResponse>>();
        expectTypeOf(() =>
            getDailyUsage({ format: "csv" }),
        ).returns.toEqualTypeOf<Promise<string>>();
        expectTypeOf(() =>
            getDailyUsage(dynamicDailyUsage),
        ).returns.toEqualTypeOf<Promise<DailyUsageResponse | string>>();
    });
});
