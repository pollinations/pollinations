// Offline Discord preview. No webhook, network access or live account data.
import { compactCard, groupDatabase, mismatchCard } from "./src/compact.js";
import { payload } from "./src/delivery.js";
import { d1Health, lockedOut, memoryKills, step } from "./src/rules.js";

const at = (time, day = 14) => Date.parse(`2026-12-${day}T${time}:00+01:00`);
const minute = "2026-12-13 16:20:00";
const db = [{ minute, mean_ms: 380, overloads: 1 }];
const errors = [
    { minute: "2026-12-13 16:15:00", failures: 2 },
    {
        minute,
        failures: 118,
        d1_failures: 118,
        ok: 699,
        top_route: "/v1/models",
    },
];
const found = d1Health(db);
groupDatabase(found, {}, db, [], errors);
const start = step({}, found, at("17:21", 13));
const recovery = step(start.state, {}, at("17:24", 13));
const memory = memoryKills([
    { worker: "pollinations-gen-production", at: at("09:37"), kills: 11 },
]);
const worker = step({}, memory, at("09:09"));
const lockout = (refusals) =>
    lockedOut([{ holds: 5, oldest: at("09:07") / 1000, refusals }]);
const detected = step({}, lockout(23), at("09:26"));
const current = step(detected.state, lockout(44), at("09:38"));
const cards = [
    compactCard("d1", recovery.actions[0].incident),
    compactCard("model:openai/gpt-6.3-astra", {
        kind: "DEGRADED",
        info: { model: "openai/gpt-6.3-astra" },
        openedAt: at("06:14"),
        closedAt: at("06:49"),
        affectedAccounts: 1,
        timeline: [
            ["06:14", 15, 15, "Detected"],
            ["06:19", 18, 31, "Improving"],
            ["06:24", 1, 2, "Improving"],
            ["06:29", 1, 2, "Still failing"],
            ["06:34", 2, 5, "Improving"],
            ["06:44", 2, 4, "Worsening"],
            ["06:49", 0, 3, "Recovered"],
        ].map(([end, failures, requests, state]) => ({
            at: at(end),
            from: end === "06:14" ? at("06:13") : at(end) - 300_000,
            state,
            requests,
            failures,
            routes: [{ provider: "openai", attempts: requests, failures }],
        })),
    }),
    compactCard("lockout", current.state.open.lockout, { now: at("09:38") }),
    compactCard(
        "memory:pollinations-gen-production",
        step(worker.state, {}, at("10:08")).actions[0].incident,
    ),
    mismatchCard(
        {
            model: "example/ministral-3",
            declared: "ministral-3:14b",
            served: "ministral-14b-2512",
        },
        at("09:02"),
    ),
];

const body = {
    content:
        "**TEST · Infra Watch design preview**\nSample incidents only. No action needed.",
    flags: 4096,
    allowed_mentions: { parse: [], users: [] },
    embeds: cards.flatMap(
        (card) => payload({ ...card, ping: false }, []).embeds,
    ),
};
console.log(JSON.stringify(body, null, 2));
