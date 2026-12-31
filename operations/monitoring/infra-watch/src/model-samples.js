import {
    getModels,
    getRegistryModelDefinition,
    isVisibleModelDefinition,
} from "../../../../shared/registry/registry.ts";
import { pipe } from "./investigate.js";
import { modelCondition, NO_PROVIDER, worseSample } from "./rules.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SAMPLE_MS = 5 * MINUTE;
// Keep more blocks than fit in one Discord embed. After prolonged downtime,
// resume at the latest windows and mark the omitted history.
const MAX_SAMPLES = 12;

const bundledModels = new Set(getModels());
const publicNames = [...bundledModels].filter((name) => {
    const model = getRegistryModelDefinition(name);
    return isVisibleModelDefinition(model) && !model.ownerUserId;
});

// Require agreement with the bundled registry. A partial response or a
// staggered Gen rollout must not retire a still-active model.
export function retirementReason(model, official, catalog) {
    if (bundledModels.has(model) || official.has(model)) return;
    if (!catalog || !publicNames.every((name) => official.has(name))) return;
    const replacement = catalog.find(
        (m) =>
            !m.community &&
            Array.isArray(m.aliases) &&
            m.aliases.includes(model),
    );
    return replacement ? `Replaced by ${replacement.name}` : "Model removed";
}

// Keep registry order even if the primary handled every request in this window.
// An observed route may predate the bundled registry or belong to a runtime model.
function sampleRoutes(model, rows) {
    const configured = bundledModels.has(model)
        ? [model, ...(getRegistryModelDefinition(model).fallbacks ?? [])]
        : [];
    const routes = new Map(
        configured.map((id, index) => [
            id,
            {
                id,
                provider: getRegistryModelDefinition(id).provider,
                fallback: index > 0,
                attempts: 0,
                failures: 0,
                excluded: 0,
            },
        ]),
    );
    for (const row of rows) {
        const fallback = Boolean(Number(row.fallback));
        // Historical primary execution IDs can differ from the public ID.
        // Our own failures before any provider call get their own line.
        const id =
            row.provider === NO_PROVIDER
                ? NO_PROVIDER
                : fallback
                  ? row.id
                  : model;
        const route = routes.get(id) ?? {
            id,
            attempts: 0,
            failures: 0,
            excluded: 0,
        };
        route.provider = row.provider;
        route.fallback = fallback;
        route.attempts += Number(row.attempts);
        route.failures += Number(row.failures);
        if (row.failures > 0 && row.last_error && row.provider !== "private")
            route.error = row.last_error;
        route.excluded += Number(row.excluded ?? 0);
        routes.set(id, route);
    }
    return [...routes.values()].sort((a, b) => a.fallback - b.fallback);
}

async function readModelSample(model, from, until, incidentFrom, tinybird) {
    const rows = await pipe(
        "infra_watch_model_sample",
        {
            model,
            window_from: Math.floor(from / 1000),
            window_until: Math.floor(until / 1000),
            incident_from: Math.floor(incidentFrom / 1000),
        },
        { fetchImpl: fetch, ...tinybird },
    );
    const rollup = rows.find((row) => Number(row.is_rollup));
    if (!rollup) throw new Error("Missing model sample totals");
    return {
        requests: Number(rollup.attempts),
        failures: Number(rollup.failures),
        callers: Number(rollup.callers),
        failing_callers: Number(rollup.failing_callers),
        overallAffected: Number(rollup.overall_affected),
        routes: sampleRoutes(
            model,
            rows.filter((row) => !Number(row.is_rollup)),
        ),
    };
}

function modelTrend(sample, previous) {
    if (!sample.requests) return "Provider failures";
    if (!sample.failures) return "No customers hit";
    if (!previous?.requests) return "Still failing";
    const change =
        sample.failures * previous.requests -
        previous.failures * sample.requests;
    if (change < 0) return "Improving";
    if (change > 0) return "Worsening";
    return "Still failing";
}

// Detection looks back 15 minutes. Until a previous incident ages out, only
// requests after its recovery can establish a new incident.
export async function checkRecurrence(model, since, now, tinybird) {
    const until = Math.floor(now / MINUTE) * MINUTE;
    if (until <= since) return null;
    const sample = await readModelSample(model, since, until, since, tinybird);
    const ok = sample.requests - sample.failures;
    // Callers only: a weak primary goes to the daily digest, never a card.
    return modelCondition({
        model,
        nonClient: sample.requests,
        ok,
        success: sample.requests ? ok / sample.requests : 1,
    });
}

const hasRouteFailure = (sample) =>
    sample.routes?.some((route) => route.failures > 0);
const quiet = (sample) => sample.requests === 0 && !hasRouteFailure(sample);
const clean = (sample) =>
    sample.requests > 0 &&
    sample.failures === 0 &&
    sample.routes?.some((route) => route.attempts > 0) &&
    !hasRouteFailure(sample);

export async function measureModel(incident, model, now, tinybird) {
    const minute = Math.floor(now / MINUTE) * MINUTE;
    const opened = Math.floor(incident.openedAt / MINUTE) * MINUTE;
    const incidentFrom = Math.max(
        opened - 15 * MINUTE,
        incident.previousRecovery ?? 0,
    );
    const latest =
        opened + Math.floor((minute - opened) / SAMPLE_MS) * SAMPLE_MS;
    incident.timeline ??= [];
    const last = incident.timeline.at(-1);
    // Older open cards used the last visible entry as their cursor, including
    // idle windows. Keep that position when removing the old empty entries.
    const until =
        incident.nextSampleAt ??
        (last ? last.at + (last.requests == null ? 0 : SAMPLE_MS) : latest);
    incident.timeline = incident.timeline.filter((sample) => !quiet(sample));
    const timeline = incident.timeline;
    const previous = timeline.at(-1);
    if (
        incident.nextSampleAt == null &&
        previous &&
        previous.at >= opened &&
        previous.at - previous.from === SAMPLE_MS &&
        clean(previous)
    ) {
        previous.state = "Recovered";
        return previous.at;
    }
    const earliest = latest - (MAX_SAMPLES - 1) * SAMPLE_MS;
    if (
        until < earliest ||
        (incident.nextSampleAt == null && !last && until > opened)
    )
        incident.timelineTruncated = true;
    for (let at = Math.max(until, earliest); at <= latest; at += SAMPLE_MS) {
        const from = Math.max(at - SAMPLE_MS, incidentFrom);
        if (timeline.at(-1)?.at === at) timeline.pop();
        const sample = { from, at, state: "Data unavailable", requests: null };
        try {
            // Idle models can stay open for weeks. Recount the full incident
            // on activity and once an hour from opening for late arrivals.
            const read = (since) =>
                readModelSample(model, from, at, since, tinybird);
            const age = at - opened;
            const recent =
                age > HOUR &&
                age % HOUR !== 0 &&
                incident.affectedAccounts != null
                    ? await read(from)
                    : null;
            const idle = recent && quiet(recent);
            const { overallAffected, ...counts } = idle
                ? recent
                : await read(incidentFrom);
            if (!idle) incident.affectedAccounts = overallAffected;
            incident.nextSampleAt = at + SAMPLE_MS;
            Object.assign(sample, counts);
            incident.info = {
                ...incident.info,
                callers: { failing_callers: sample.failing_callers },
            };
            if (quiet(sample)) continue;
            sample.state =
                at === opened
                    ? "Detected"
                    : modelTrend(sample, timeline.at(-1));
        } catch (error) {
            console.error(`model sample ${model}: ${error.message}`);
            incident.nextSampleAt = at;
        }
        timeline.push(sample);
        if (timeline.length > MAX_SAMPLES) {
            const oldest = timeline.shift();
            incident.firstSample ??= oldest;
            incident.earlierPeak = worseSample(incident.earlierPeak, oldest);
            incident.timelineTruncated = true;
        }
        if (sample.requests == null) break;
        if (at - from === SAMPLE_MS && clean(sample)) {
            sample.state = "Recovered";
            return at;
        }
    }
    return null;
}
