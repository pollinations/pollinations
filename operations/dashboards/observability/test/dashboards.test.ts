import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
    currentDashboards,
    DEFAULT_DASHBOARD_UID,
    dashboardSrc,
    readDashboardUid,
    readRange,
} from "../frontend/src/dashboards.ts";

test("lists dashboards sorted by title", () => {
    assert.deepEqual(
        currentDashboards([
            { uid: "users-balances-rebuild", title: "Users & Balances" },
            { uid: "core-api-rebuild", title: "Direct API" },
        ]),
        [
            { uid: "core-api-rebuild", title: "Direct API" },
            { uid: "users-balances-rebuild", title: "Users & Balances" },
        ],
    );
});

test("ignores search rows without a uid or title", () => {
    assert.deepEqual(
        currentDashboards([{ title: "No uid" }, { uid: "no-title" }, {}]),
        [],
    );
});

test("falls back to the Grafana home dashboard without a url parameter", () => {
    assert.equal(readDashboardUid(""), DEFAULT_DASHBOARD_UID);
    assert.equal(readDashboardUid("?d="), DEFAULT_DASHBOARD_UID);
    assert.equal(readDashboardUid("?d=core-api-rebuild"), "core-api-rebuild");
});

test("keeps kiosk mode and the chosen range on the embedded dashboard url", () => {
    assert.equal(
        dashboardSrc("core-api-rebuild", "30d"),
        "/grafana/d/core-api-rebuild?kiosk&hideLogo&from=now-30d/d&to=now-1d/d",
    );
    assert.equal(
        dashboardSrc("core-api-rebuild", "90d"),
        "/grafana/d/core-api-rebuild?kiosk&hideLogo&from=now-90d/d&to=now-1d/d",
    );
});

test("falls back to 30 days for a missing or unknown range", () => {
    assert.equal(readRange(""), "30d");
    assert.equal(readRange("?range=7d"), "7d");
    assert.equal(readRange("?range=1y"), "30d");
    assert.equal(readRange("?range=toString"), "30d");
});

test("starts every linear time-series y-axis at zero", () => {
    const dir = new URL("../provisioning/dashboards/", import.meta.url);
    const missing = readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .flatMap((file) =>
            JSON.parse(readFileSync(new URL(file, dir), "utf8"))
                .panels.filter((panel) => {
                    if (panel.type !== "timeseries") return false;
                    const { min, custom = {} } = panel.fieldConfig.defaults;
                    // Log axes cannot include zero; balances may go negative.
                    return (
                        custom.scaleDistribution?.type !== "log" &&
                        min !== 0 &&
                        custom.axisSoftMin !== 0
                    );
                })
                .map((panel) => `${file}: ${panel.title}`),
        );
    assert.deepEqual(missing, []);
});

test("only reads Tinybird pipes explicitly granted to Grafana's token", () => {
    const pipesDir = new URL(
        "../../../../enter.pollinations.ai/observability/pipes/",
        import.meta.url,
    );
    // No internal pipes left means nothing to guard, not a broken deploy.
    const pipes = (existsSync(pipesDir) ? readdirSync(pipesDir) : [])
        .filter((file) => file.endsWith(".pipe"))
        .filter(
            (file) =>
                !/^TOKEN tinybird_read READ$/m.test(
                    readFileSync(new URL(file, pipesDir), "utf8"),
                ),
        )
        .map((file) => file.slice(0, -".pipe".length));
    const dir = new URL("../provisioning/dashboards/", import.meta.url);
    const reads = readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .flatMap((file) =>
            JSON.parse(readFileSync(new URL(file, dir), "utf8")).panels.flatMap(
                (panel) =>
                    (panel.targets ?? []).flatMap(({ rawSql = "" }) =>
                        pipes
                            .filter((pipe) =>
                                new RegExp(`\\b${pipe}\\b`).test(rawSql),
                            )
                            .map(
                                (pipe) =>
                                    `${file}: ${panel.title} reads ${pipe}`,
                            ),
                    ),
            ),
        );
    assert.deepEqual(reads, []);
});

test("fallback panels count only final rescues and keep the two balances separate", () => {
    const source = readFileSync(
        new URL(
            "../../../../enter.pollinations.ai/observability/materializations/model_fallback_daily_mv.pipe",
            import.meta.url,
        ),
        "utf8",
    );
    assert.match(source, /\bAND is_final\b/);
    assert.match(source, /\bok AND is_billed_usage\b/);
    assert.match(source, /\bresolved_model_requested AS model\b/);
    // App markup belongs to the app owner. It cannot cover a provider bill.
    assert.match(source, /\bdev_price\b/);
    assert.doesNotMatch(source, /\btotal_price\b/);

    const dashboard = JSON.parse(
        readFileSync(
            new URL(
                "../provisioning/dashboards/platform-usage-rebuild.json",
                import.meta.url,
            ),
            "utf8",
        ),
    );
    const queries = dashboard.panels
        .flatMap((panel) => panel.targets ?? [])
        .map((target) => target.rawSql ?? "")
        .filter((sql) => sql.includes("FROM model_fallback_daily"));
    assert.equal(queries.length, 2);
    for (const sql of queries) {
        assert.match(sql, /\$__dateFilter\(day\)/);
        assert.match(
            sql,
            /sumMergeIf\(fallback_cost, funding_source = 'quest'\) AS quest_cost/,
        );
        assert.match(
            sql,
            /sumMergeIf\(fallback_cost, funding_source = 'paid'\) AS paid_cost/,
        );
    }
});

test("wallet panels never read partial user uploads, even for the activity cutoff", () => {
    const dashboard = JSON.parse(
        readFileSync(
            new URL(
                "../provisioning/dashboards/users-balances-rebuild.json",
                import.meta.url,
            ),
            "utf8",
        ),
    );
    for (const { id, title, targets } of dashboard.panels) {
        for (const { rawSql = "" } of targets ?? []) {
            assert.doesNotMatch(rawSql, /\bd1_user\b/i, title);
            if ([1, 6, 7, 10].includes(id)) {
                assert.match(rawSql, /\bcurrent_d1_user\b/, title);
            }
        }
    }
});
