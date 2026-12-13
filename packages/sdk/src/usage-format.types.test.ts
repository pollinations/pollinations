import { expectTypeOf, it } from "vitest";
import type {
    DailyUsageOptions,
    DailyUsageResponse,
    UsageOptions,
    UsageResponse,
} from "./index.js";
import { getDailyUsage, getUsage, type Pollinations } from "./index.js";

function cases(
    client: Pollinations,
    usage: UsageOptions,
    daily: DailyUsageOptions,
) {
    expectTypeOf(client.accountUsage(usage)).toEqualTypeOf<
        Promise<UsageResponse | string>
    >();
    expectTypeOf(client.accountUsageDaily(daily)).toEqualTypeOf<
        Promise<DailyUsageResponse | string>
    >();
    expectTypeOf(getUsage(usage)).toEqualTypeOf<
        Promise<UsageResponse | string>
    >();
    expectTypeOf(getDailyUsage(daily)).toEqualTypeOf<
        Promise<DailyUsageResponse | string>
    >();

    expectTypeOf(client.accountUsage()).toEqualTypeOf<Promise<UsageResponse>>();
    expectTypeOf(client.accountUsageDaily({ format: "json" })).toEqualTypeOf<
        Promise<DailyUsageResponse>
    >();
    expectTypeOf(getUsage({ format: "json" })).toEqualTypeOf<
        Promise<UsageResponse>
    >();
    expectTypeOf(getDailyUsage()).toEqualTypeOf<Promise<DailyUsageResponse>>();
    expectTypeOf(client.accountUsage({ format: "csv" })).toEqualTypeOf<
        Promise<string>
    >();
    expectTypeOf(client.accountUsageDaily({ format: "csv" })).toEqualTypeOf<
        Promise<string>
    >();
    expectTypeOf(getUsage({ format: "csv" })).toEqualTypeOf<Promise<string>>();
    expectTypeOf(getDailyUsage({ format: "csv" })).toEqualTypeOf<
        Promise<string>
    >();
}
it("typechecks usage return types without making requests", () => {
    expectTypeOf(cases).toBeFunction();
});
