import {
    getModels,
    getRegistryModelDefinition,
} from "../../../../shared/registry/registry.ts";
import { pipe } from "./investigate.js";

const MINUTE = 60_000;
const SAMPLE_MS = 5 * MINUTE;
// Keep more blocks than fit in one Discord embed. After prolonged downtime,
// resume at the latest windows and mark the omitted history.
const MAX_SAMPLES = 12;

const bundledModels = new Set(getModels());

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
                finalFailures: 0,
                excluded: 0,
            },
        ]),
    );
    for (const row of rows) {
        const fallback = Boolean(Number(row.fallback));
        // Historical primary execution IDs can differ from the public ID.
        const id = fallback ? row.id : model;
        const route = routes.get(id) ?? {
            id,
            attempts: 0,
            failures: 0,
            finalFailures: 0,
            excluded: 0,
        };
        route.provider = row.provider;
        route.fallback = fallback;
        route.attempts += Number(row.attempts);
        route.failures += Number(row.failures);
        route.finalFailures += Number(row.final_failures);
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

function modelTrend(sample, previous, confirming, kind) {
    if (!sample.requests) return "No eligible requests";
    if (!sample.failures) {
        if (kind === "PRIMARY_WEAK" && !confirming) return "Primary weak";
        return confirming ? "Confirming recovery" : "No final failures";
    }
    if (!previous?.requests) return "Still failing";
    const change =
        sample.failures * previous.requests -
        previous.failures * sample.requests;
    if (change < 0) return "Improving";
    if (change > 0) return "Worsening";
    return "Still failing";
}

export async function measureModel(incident, model, now, tinybird, confirming) {
    const minute = Math.floor(now / MINUTE) * MINUTE;
    const opened = Math.floor(incident.openedAt / MINUTE) * MINUTE;
    // Include the full window that triggered the opening alert in overall impact.
    const incidentFrom = opened - 15 * MINUTE;
    const latest =
        opened + Math.floor((minute - opened) / SAMPLE_MS) * SAMPLE_MS;
    incident.timeline ??= [];
    const timeline = incident.timeline;
    const last = timeline.at(-1);
    // A failed read can be retried at exactly the same bounds on the next check.
    const retry = last && last.requests == null;
    let until = last ? last.at + (retry ? 0 : SAMPLE_MS) : latest;
    if (until < latest - (MAX_SAMPLES - 1) * SAMPLE_MS) {
        until = latest - (MAX_SAMPLES - 1) * SAMPLE_MS;
        incident.timelineTruncated = true;
    }
    if (!last && until > opened) incident.timelineTruncated = true;
    const ends = [];
    for (; until <= latest; until += SAMPLE_MS) ends.push(until);
    if (incident.closedAt && minute > latest) ends.push(minute);

    for (const at of ends) {
        const from = at > latest ? latest : at - SAMPLE_MS;
        if (timeline.at(-1)?.at === at) timeline.pop();
        const sample = { from, at, state: "Data unavailable", requests: null };
        try {
            const { overallAffected, ...counts } = await readModelSample(
                model,
                from,
                at,
                incidentFrom,
                tinybird,
            );
            incident.affectedAccounts = overallAffected;
            Object.assign(sample, counts);
            sample.state =
                at === opened
                    ? "Detected"
                    : modelTrend(
                          sample,
                          timeline.at(-1),
                          confirming && at === ends.at(-1),
                          incident.kind,
                      );
            incident.info = {
                ...incident.info,
                callers: { failing_callers: sample.failing_callers },
            };
        } catch (error) {
            console.error(`model sample ${model}: ${error.message}`);
            // Keep the last verified impact while the new measurement is unavailable.
        }
        timeline.push(sample);
        if (timeline.length > MAX_SAMPLES) {
            timeline.shift();
            incident.timelineTruncated = true;
        }
    }
    if (incident.closedAt && timeline.length)
        timeline.at(-1).state = "Recovered";
}
