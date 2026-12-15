import {
    env,
    evictDurableObject,
    runDurableObjectAlarm,
} from "cloudflare:test";
import { expect, it } from "vitest";
import {
    applySandflowLimit,
    createSandflowLimits,
    SANDFLOW_LEASE_MS,
    type SandflowQuota,
} from "../../src/model3d/sandflowLimits.ts";

const dust = "sandflow/dust-v1-9b";
const instant = "sandflow/sand3d-instant-v1";
const paidInstant = "sandflow/sand3d-instant-v1:paid";

// Both integration tests share the same provider-wide Durable Object.
async function clearQuota() {
    const namespace = env.COMMUNITY_MODEL_RATE_LIMITER;
    await runDurableObjectAlarm(
        namespace.get(namespace.idFromName("provider:sandflow")),
    );
}

it("admits only one simultaneous Dust request and leaves room for free Instant", async ({
    onTestFinished,
}) => {
    onTestFinished(clearQuota);
    const jobs = [dust, dust].map((model) =>
        createSandflowLimits(env, "one", model),
    );
    const results = await Promise.allSettled(jobs.map((job) => job.start()));
    expect(
        results.filter((result) => result.status === "rejected"),
    ).toMatchObject([{ reason: { status: 429 } }]);
    await createSandflowLimits(env, "one", instant).start();
});

it.each([dust, instant])(
    "limits %s per account even after completion or minute rollover",
    (model) => {
        const quota: SandflowQuota = { jobs: [], calls: [], pauseUntil: 0 };
        const start = (ticket: string, now: number, user = "one") =>
            applySandflowLimit(
                quota,
                { kind: "start", user, paid: false, model, ticket },
                now,
                true,
            );
        expect(start("first", 0)).toBe(0);
        expect(start("other", 0, "another")).toBe(0);
        expect(start("second", 60_000)).toBeGreaterThan(0);
        applySandflowLimit(
            quota,
            { kind: "finish", ticket: "first" },
            61_000,
            true,
        );
        expect(start("second", 61_000)).toBe(0);
        applySandflowLimit(
            quota,
            { kind: "finish", ticket: "second" },
            62_000,
            true,
        );
        expect(start("third", 120_999)).toBe(1);
        expect(start("third", 121_000)).toBe(0);
    },
);

it("keeps two paid starts per account and the combined Sandflow cap", () => {
    const quota: SandflowQuota = { jobs: [], calls: [], pauseUntil: 0 };
    const job = {
        kind: "start",
        user: "one",
        model: paidInstant,
        paid: true,
        ticket: "first",
    } as const;
    expect(applySandflowLimit(quota, job, 0, true)).toBe(0);
    expect(
        applySandflowLimit(quota, { ...job, ticket: "second" }, 0, true),
    ).toBe(0);
    const free = { ...job, model: instant, paid: false, ticket: "third" };
    expect(applySandflowLimit(quota, free, 0, true)).toBe(60_000);
    expect(applySandflowLimit(quota, free, 60_000, true)).toBeGreaterThan(0);
});

it("reserves starts atomically and persists the shared provider cooldown across eviction", async ({
    onTestFinished,
}) => {
    onTestFinished(clearQuota);
    let delay = 0;
    const jobs = Array.from({ length: 3 }, (_, i) =>
        createSandflowLimits(env, String(i), dust, (seconds) => {
            delay = seconds;
        }),
    );
    const started = await Promise.allSettled(jobs.map((job) => job.start()));
    expect(
        started.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(2);
    expect(
        started.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { status: 429 } });
    expect(delay).toBeGreaterThan(0);
    await jobs[0].backoff(
        new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
    );
    const namespace = env.COMMUNITY_MODEL_RATE_LIMITER;
    await evictDurableObject(
        namespace.get(namespace.idFromName("provider:sandflow")),
    );
    await expect(
        createSandflowLimits(env, "another", dust, (seconds) => {
            delay = seconds;
        }).start(),
    ).rejects.toMatchObject({ status: 429 });
    expect(delay).toBeGreaterThan(110);
});

it("reserves uploads through submission, and releasing twice never refunds starts", () => {
    const quota: SandflowQuota = { jobs: [], calls: [], pauseUntil: 0 };
    const user = "one";
    const start = {
        kind: "start",
        model: dust,
        paid: false,
        user,
        ticket: "first",
    } as const;
    expect(
        applySandflowLimit(quota, { ...start, kind: "upload" }, 0, true),
    ).toBe(0);
    expect(
        applySandflowLimit(
            quota,
            { kind: "submit", ticket: "first" },
            80_000,
            true,
        ),
    ).toBe(0);
    expect(
        applySandflowLimit(
            quota,
            { ...start, model: instant, ticket: "second" },
            90_000,
            true,
        ),
    ).toBe(0);
    const finish = { kind: "finish", ticket: "first" } as const;
    applySandflowLimit(quota, finish, 91_000, true);
    applySandflowLimit(quota, finish, 91_000, true);
    expect(
        applySandflowLimit(quota, { ...start, ticket: "third" }, 92_000, true),
    ).toBe(48_000);
    expect(
        applySandflowLimit(quota, { ...start, ticket: "third" }, 140_000, true),
    ).toBe(0);
    expect(
        applySandflowLimit(
            quota,
            { ...start, ticket: "fourth" },
            200_000,
            true,
        ),
    ).toBeGreaterThan(0);
    expect(
        applySandflowLimit(
            quota,
            { ...start, ticket: "fourth" },
            200_000 + SANDFLOW_LEASE_MS,
            true,
        ),
    ).toBe(0);
});

it("bounds production starts and active jobs across accounts and counts polls against the rolling call limit", () => {
    const quota: SandflowQuota = { jobs: [], calls: [], pauseUntil: 0 };
    const start = (i: number) => ({
        kind: "start" as const,
        model: paidInstant,
        paid: true,
        ticket: String(i),
        user: String(i),
    });
    for (let i = 0; i < 32; i++) {
        const now = Math.floor(i / 12) * 60_000;
        if (i === 12)
            expect(applySandflowLimit(quota, start(i), 59_999, true)).toBe(1);
        expect(applySandflowLimit(quota, start(i), now, true)).toBe(0);
    }
    expect(applySandflowLimit(quota, start(32), 120_000, true)).toBeGreaterThan(
        0,
    );
    const poll = { kind: "request", ticket: "0" } as const;
    for (let i = 8; i < 76; i++)
        expect(applySandflowLimit(quota, poll, 120_000, true)).toBe(0);
    expect(applySandflowLimit(quota, poll, 179_999, true)).toBe(1);
    expect(applySandflowLimit(quota, poll, 180_000, true)).toBe(0);
});

it("reserves four production starts for paid jobs and never renews a stalled job by polling", () => {
    const quota: SandflowQuota = { jobs: [], calls: [], pauseUntil: 0 };
    const start = (i: number, paid: boolean) =>
        applySandflowLimit(
            quota,
            {
                kind: "start",
                model: paid ? paidInstant : instant,
                paid,
                ticket: String(i),
                user: String(i),
            },
            0,
            true,
        );
    for (let i = 0; i < 8; i++) expect(start(i, false)).toBe(0);
    expect(start(8, false)).toBe(60000);
    for (let i = 8; i < 12; i++) expect(start(i, true)).toBe(0);
    expect(start(12, true)).toBe(60000);
    const poll = { kind: "request", ticket: "8" } as const;
    expect(applySandflowLimit(quota, poll, SANDFLOW_LEASE_MS - 1, true)).toBe(
        0,
    );
    expect(applySandflowLimit(quota, poll, SANDFLOW_LEASE_MS, true)).toBeNull();
});
