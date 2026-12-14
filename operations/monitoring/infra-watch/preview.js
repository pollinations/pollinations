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
// These synthetic examples use exactly one attempt per route before
// moving to the next one. Only the last result reaches the caller.
function modelExample(model, samples, affectedAccounts = 0) {
    const timeline = samples.map(([end, state, ...counts]) => ({
        at: at(end),
        state,
        requests: counts[0],
        failures: counts.at(-1),
        routes: counts.slice(1).map((failures, index) => ({
            provider: ["Azure", "OpenAI", "OpenRouter"][index],
            fallback: index > 0,
            attempts: counts[index],
            failures,
        })),
    }));
    return compactCard(`model:${model}`, {
        kind: "DEGRADED",
        info: { model },
        affectedAccounts,
        timeline,
        openedAt: timeline[0].at,
        closedAt: timeline.at(-1).at,
    });
}
const cards = [
    modelExample("example/first-fallback", [
        ["10:00", "Detected", 20, 8, 0],
        ["10:05", "Recovered", 20, 0],
    ]),
    modelExample("example/second-fallback", [
        ["10:10", "Detected", 20, 8, 3, 0],
        ["10:15", "Recovered", 20, 0],
    ]),
    modelExample(
        "example/customer-errors",
        [
            ["10:20", "Detected", 20, 8, 5, 4],
            ["10:25", "Improving", 20, 5, 2, 1],
            ["10:30", "No customers hit", 20, 3, 0],
            ["10:35", "Recovered", 20, 0],
        ],
        2,
    ),
    compactCard("d1", recovery.actions[0].incident),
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
