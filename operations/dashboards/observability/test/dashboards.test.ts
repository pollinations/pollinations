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
