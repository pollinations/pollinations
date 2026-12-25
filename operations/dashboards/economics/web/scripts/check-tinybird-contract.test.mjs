import { expect, test } from "vitest";
import { FIXTURES } from "../src/fixtures";
import { validatePipeRows } from "../src/lib/pipeContracts.ts";
import {
    checkDriveBinding,
    checkTinybirdContract,
    REQUIRED_PIPES,
} from "./check-tinybird-contract.mjs";

const pipeName = (url) => new URL(url).pathname.split("/").at(-1).slice(0, -5);
const revenue = "economics_revenue_share_api";
const columns = Object.entries(FIXTURES[revenue][0]).map(([name, value]) => ({
    name,
    type:
        typeof value === "string"
            ? "String"
            : ["paid_requests", "quest_requests"].includes(name)
              ? "UInt64"
              : "Float64",
}));
const validResponse = (url) =>
    pipeName(url) === revenue
        ? Response.json({ data: [], meta: columns })
        : Response.json({ data: FIXTURES[pipeName(url)] });

test("checks only the schema for revenue share and reads all other pipes", async () => {
    const requested = [];
    await checkTinybirdContract({
        api: "https://tinybird.test",
        token: "redacted",
        fetchImpl: async (url, options) => {
            requested.push({ url, options });
            return validResponse(url);
        },
    });

    expect(requested.map(({ url }) => pipeName(url))).toEqual(REQUIRED_PIPES);
    for (const { url } of requested) {
        expect(Object.fromEntries(new URL(url).searchParams)).toEqual(
            pipeName(url) === revenue ? { q: "SELECT * FROM _ LIMIT 0" } : {},
        );
    }
    expect(
        requested.every(
            ({ options }) =>
                options.headers.Authorization === "Bearer redacted",
        ),
    ).toBe(true);
});

test("blocks deployment when a pipe is absent or malformed", async () => {
    await expect(
        checkTinybirdContract({
            api: "https://tinybird.test",
            token: "redacted",
            fetchImpl: async (url) => {
                if (url.includes("economics_pollen_usage_api")) {
                    return Response.json({ rows: [] });
                }
                return validResponse(url);
            },
        }),
    ).rejects.toThrow(/economics_pollen_usage_api: invalid shape/);
});

test.each(REQUIRED_PIPES.filter((pipe) => pipe !== revenue))(
    "rejects an empty required dataset: %s",
    async (pipe) => {
        await expect(
            checkTinybirdContract({
                api: "https://tinybird.test",
                token: "redacted",
                fetchImpl: async (url) =>
                    pipeName(url) === pipe
                        ? Response.json({ data: [] })
                        : validResponse(url),
            }),
        ).rejects.toThrow(`${pipe}: no rows`);
    },
);

test.each([
    [Response.json({ data: [] }), "expected column metadata only"],
    [
        Response.json({ data: FIXTURES[revenue], meta: columns }),
        "expected column metadata only",
    ],
    [
        Response.json({
            data: [],
            meta: columns.filter((c) => c.name !== "github_username"),
        }),
        "github_username: expected String",
    ],
    [
        Response.json({
            data: [],
            meta: columns.map((c) =>
                c.name === "paid_usage" ? { ...c, type: "String" } : c,
            ),
        }),
        "paid_usage: expected Float64",
    ],
    [new Response("private details", { status: 403 }), "HTTP 403"],
])("blocks revenue share deployment on %s (%s)", async (response, message) => {
    await expect(
        checkTinybirdContract({
            api: "https://tinybird.test",
            token: "redacted",
            fetchImpl: async (url) =>
                pipeName(url) === revenue ? response : validResponse(url),
        }),
    ).rejects.toThrow(message);
});

test.each([
    ["github_username", null, "github_username: expected string"],
    ["sources_json", '[{"type":"app"}]', "Revenue Share source 0 is invalid"],
])(
    "still rejects invalid revenue share %s on dashboard load",
    (field, value, message) => {
        expect(() =>
            validatePipeRows(
                revenue,
                FIXTURES[revenue].map((row) => ({ ...row, [field]: value })),
            ),
        ).toThrow(message);
    },
);

test.each([
    ["economics_bank_ledger_api", "amount", "100", "amount: expected number"],
    [
        "economics_user_balances_api",
        "users",
        0,
        "expected one populated D1 snapshot row",
    ],
])("rejects incompatible %s.%s", async (pipe, field, value, message) => {
    await expect(
        checkTinybirdContract({
            api: "https://tinybird.test",
            token: "redacted",
            fetchImpl: async (url) =>
                pipeName(url) === pipe
                    ? Response.json({
                          data: FIXTURES[pipe].map((row) => ({
                              ...row,
                              [field]: value,
                          })),
                      })
                    : validResponse(url),
        }),
    ).rejects.toThrow(message);
});

test("reports all failing endpoints without reflecting provider response bodies", async () => {
    const requested = [];
    await expect(
        checkTinybirdContract({
            api: "https://tinybird.test",
            token: "redacted",
            fetchImpl: async (url) => {
                const pipe = pipeName(url);
                requested.push(pipe);
                if (pipe === REQUIRED_PIPES[0])
                    throw new Error("private upstream details");
                if (pipe === REQUIRED_PIPES[1])
                    return new Response("private upstream details", {
                        status: 404,
                    });
                if (pipe === REQUIRED_PIPES[2])
                    return new Response("private upstream details");
                return validResponse(url);
            },
        }),
    ).rejects.toThrow(
        /economics_bank_ledger_api: request failed; economics_vendor_ledger_api: HTTP 404; economics_pollen_usage_api: invalid JSON/,
    );
    expect(requested).toEqual(REQUIRED_PIPES);
});

test("validates the configured staging credit usage snapshot using the same credit usage contract", async () => {
    const requested = [];
    await checkTinybirdContract({
        api: "https://tinybird.test",
        token: "redacted",
        pollenPipe: "economics_pollen_usage_snapshot_api",
        fetchImpl: async (url) => {
            requested.push(pipeName(url));
            return pipeName(url) === "economics_pollen_usage_snapshot_api"
                ? Response.json({ data: FIXTURES.economics_pollen_usage_api })
                : validResponse(url);
        },
    });
    expect(requested).toContain("economics_pollen_usage_snapshot_api");
    expect(requested).not.toContain("economics_pollen_usage_api");
});

test("requires a runtime Drive binding without contacting Google or leaking its value", () => {
    for (const value of [
        undefined,
        "invalid-test-value",
        "{}",
        '{"client_email":"test@example.invalid"}',
    ]) {
        expect(() =>
            checkDriveBinding({ ECONOMICS_GOOGLE_DRIVE_CREDENTIALS: value }),
        ).toThrow("must be configured before deployment");
    }
    expect(() =>
        checkDriveBinding({
            ECONOMICS_GOOGLE_DRIVE_CREDENTIALS: JSON.stringify({
                client_email: "test@example.invalid",
                private_key: "artificial-test-value",
            }),
        }),
    ).not.toThrow();
});
