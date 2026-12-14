import {
    AMBER,
    COLOR,
    D1_SLOW_MS,
    duration,
    EARLY_MIN_FAILURES,
    earlyErrors,
    MEMORY_WORKERS,
    modelOf,
    NEUTRAL,
    NO_PROVIDER,
    pings,
    renderCard,
    STALE_JOBS,
    sampleBadge,
    worseSample,
} from "./rules.js";

const time = (ms) => `<t:${Math.floor(ms / 1000)}:t>`;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const inline = (value) => `\`${String(value).replace(/[`\r\n]/g, " ")}\``;

const boldName = (value) =>
    `**${value.replace(/[\r\n]/g, " ").replace(/[\\*`_~|<>[\]]/g, "\\$&")}**`;

// Compare actual bad minutes, not the two overlapping lookback windows.
// Remember covered minutes so a cleared D1 incident cannot reappear as
// a new 30-minute burst. Never hide a separate non-database burst.
export function groupDatabase(found, open, rows, covered = [], errors) {
    const { d1 } = found;
    if (d1 && open.d1?.info.burst) d1.burst = open.d1.info.burst;
    if (!errors) return covered;
    const previous = new Set(covered);
    const matched = [];
    const remaining = [];
    for (const row of errors) {
        const pressure = d1 && rows?.find((r) => r.minute === row.minute);
        const underPressure =
            pressure &&
            (pressure.overloads > 0 ||
                (d1.slow && pressure.mean_ms >= D1_SLOW_MS));
        const database = row.d1_failures ?? 0;
        const matches =
            underPressure &&
            database * 2 >= row.failures &&
            row.failures >= EARLY_MIN_FAILURES;
        if (!matches && !previous.has(row.minute)) {
            remaining.push(row);
            continue;
        }
        // A separate R2 or API burst can happen in the very same minute.
        const other = {
            ...row,
            failures: row.failures - database,
            d1_failures: 0,
        };
        if (other.failures >= EARLY_MIN_FAILURES) remaining.push(other);
        if (underPressure && database) {
            matched.push(
                other.failures >= EARLY_MIN_FAILURES
                    ? {
                          ...row,
                          failures: database,
                          r2_failures: 0,
                          top_route: null,
                      }
                    : row,
            );
            previous.add(row.minute);
        }
    }
    const standalone = earlyErrors(remaining).early;
    if (standalone) found.early = standalone;
    else delete found.early;
    if (!matched.length) return covered;
    // Keep an earlier request alert's receipt when D1 telemetry comes in late.
    const prior = open.early;
    if (
        prior?.pinged &&
        !open.d1 &&
        !standalone &&
        prior.info.d1 * 2 >= prior.info.failures
    ) {
        open.d1 = { ...prior, kind: d1.kind, start: d1 };
        delete open.early;
    }
    // Include quiet minutes for the window totals only when this is
    // the only burst. Another alert owns any independent bad minutes.
    const burst = earlyErrors(
        standalone
            ? matched
            : errors.filter(
                  (row) =>
                      row.failures < EARLY_MIN_FAILURES ||
                      matched.includes(row),
              ),
    ).early;
    if (burst && (!d1.burst || burst.worst >= d1.burst.worst)) d1.burst = burst;
    return [...previous].slice(-30);
}

export function mismatchCard({ model, declared, served }, at) {
    return {
        title: "Community · Model name mismatch",
        color: 0x5796ee,
        text: [
            `Needs review · Observed ${time(at)}`,
            "",
            boldName(model),
            `Requested ${inline(declared)} · Reported ${inline(served)}`,
            "Check the model fingerprint before contacting the publisher.",
        ].join("\n"),
    };
}

// Only final responses count toward the failure rate. Provider attempts
// can include retries of the same request.
function historyBlock(sample, current, worst) {
    const { at, from, state, failures, requests, routes = [] } = sample;
    const badge = sampleBadge(sample);
    const range =
        from != null && at - from < 300_000
            ? `${time(from)}–${time(at)}`
            : time(at);
    const when = current ? range : `${badge} ${range}`;
    if (requests == null) return `${when} · Data unavailable`;
    let line = `${when} · No final requests`;
    if (requests) {
        const rounded = Math.round((100 * failures) / requests);
        const rate = failures && !rounded ? "<1" : rounded;
        let label = state;
        if (badge === "🟡")
            label = routes.some((r) => r.fallback && r.attempts > r.failures)
                ? "Fallback succeeded"
                : "No customer errors";
        else if (failures && worst) label = "Worst";
        line = `${when} · **${rate}% failed** (${failures}/${requests}) · ${label}`;
    }
    if (state === "Recovered" || badge === "🟢") return line;
    let fallback = 0;
    for (const route of routes) {
        const internal = route.provider === NO_PROVIDER;
        const role = internal
            ? "Before provider call"
            : route.fallback
              ? `Fallback ${++fallback}`
              : "Primary";
        if (!route.attempts) continue;
        const name = internal ? role : `${role} · ${inline(route.provider)}`;
        const result = route.failures
            ? `${route.failures}/${route.attempts} failed`
            : `${route.attempts}/${route.attempts} succeeded`;
        const row = `\n　${name} · ${result}`;
        // Leave room for both the peak and the latest sample even with many routes.
        if (line.length + row.length > 1500)
            return `${line}\n　_More routes omitted_`;
        line += row;
    }
    return line;
}

function modelHistory(incident) {
    const { timeline, firstSample, earlierPeak, closedAt } = incident;
    const worst = timeline.reduce(worseSample, earlierPeak);
    const latest = timeline.at(-1);
    const samples = [];
    if (firstSample) samples.push(firstSample);
    if (earlierPeak && earlierPeak.at !== firstSample?.at)
        samples.push(earlierPeak);
    samples.push(...timeline);
    const blocks = samples.map((sample) => ({
        sample,
        text: historyBlock(
            sample,
            closedAt == null && sample === latest,
            closedAt != null && sample.at === worst.at,
        ),
    }));
    // Drop whole windows, keeping the worst customer impact and current status.
    let omitted = incident.timelineTruncated;
    while (blocks.reduce((n, block) => n + block.text.length + 2, 0) > 3500) {
        const index = blocks.findIndex(
            ({ sample }, i) =>
                i > 0 && sample.at !== worst.at && sample !== latest,
        );
        blocks.splice(Math.max(0, index), 1);
        omitted = true;
    }
    const lines = blocks.map((block) => block.text);
    if (omitted) {
        // Put the marker before the continuous tail of recent samples.
        let recent = blocks.length - 1;
        while (
            recent > 0 &&
            blocks[recent - 1].sample ===
                timeline.at(recent - blocks.length - 1)
        )
            recent--;
        lines.splice(recent, 0, "_Earlier samples omitted_");
    }
    return lines.join("\n\n");
}

export function compactCard(key, incident, options) {
    const {
        kind,
        info,
        openedAt,
        closedAt,
        peak,
        timeline = [],
        affectedAccounts,
    } = incident;
    const closed = closedAt != null;
    const model = modelOf(key);
    const recoveredInHistory =
        closed && model && timeline.at(-1)?.state === "Recovered";
    const data = closed ? (peak ?? info) : info;
    let title;
    let severe = info.severe;
    let modelStatus;
    let timing = closed
        ? duration(closedAt - openedAt)
        : `Detected ${time(openedAt)}`;
    const details = [];
    if (model) {
        title = model;
        const latest = timeline.at(-1);
        modelStatus = sampleBadge(latest);
        severe = modelStatus === "🔴";
        const impact = [];
        if (
            closed &&
            !incident.timelineTruncated &&
            timeline.every((s) => s.requests != null)
        ) {
            const total = timeline.reduce((n, s) => n + s.requests, 0);
            const failures = timeline.reduce((n, s) => n + s.failures, 0);
            if (total) impact.push(`**${failures}/${total} requests failed**`);
        }
        if (affectedAccounts)
            impact.push(
                `${timeline.at(-1)?.requests == null ? "At least " : ""}${count(affectedAccounts, "account")} affected`,
            );
        if (impact.length) details.push(impact.join(" · "));
        if (timeline.length)
            details.push("", "**5-minute history**", modelHistory(incident));
        else details.push("Waiting for the first sample");
    } else if (kind === "D1_PRESSURE" || kind === "EARLY_ERRORS") {
        const burst = kind === "EARLY_ERRORS" ? info : info.burst;
        const database =
            kind === "D1_PRESSURE" || burst.d1 * 2 >= burst.failures;
        const cause = info.overloads
            ? "overload"
            : info.slow
              ? "high latency"
              : "request failures";
        const storage = !database && burst.r2 * 2 >= burst.failures;
        title = database
            ? `Database · D1 ${cause}`
            : storage
              ? "Storage · R2 write failures"
              : "API · Error burst";
        severe = burst?.severe;
        if (burst) {
            details.push(
                `**${count(burst.worst, "failure")} in the worst minute**`,
            );
            const other = burst.failures - burst.d1 - burst.r2;
            const causes = [
                burst.d1 && `${burst.d1} database`,
                burst.r2 && `${burst.r2} storage`,
                other && `${other} other`,
            ].filter(Boolean);
            details.push(`30 min · ${causes.join(" · ")}`);
            if (burst.route && burst.route !== "/*")
                details.push(`Top route · ${inline(burst.route)}`);
            if (kind === "EARLY_ERRORS")
                timing = `Last bad minute ${time(burst.lastAt)} · ${count(burst.bursts, "bad minute")}`;
        }
        if (!burst || !closed) {
            if (info.overloads)
                details.push(
                    `${count(info.overloads, "overloaded D1 call")} in 3 min`,
                );
            if (info.slow)
                details.push(
                    `Mean latency ≥${D1_SLOW_MS} ms for consecutive minutes`,
                );
        }
    } else if (kind === "MEMORY_EXCEEDED") {
        const worker = MEMORY_WORKERS[data.worker].replace(/^./, (c) =>
            c.toUpperCase(),
        );
        title = `${worker} · Memory limit exceeded`;
        details.push(
            `**${closed ? "Peak · " : ""}${count(data.kills, "invocation")} killed in 30 min**`,
        );
        details.push(`128 MB limit · Last failure ${time(info.lastAt)}`);
        if (closed) timing = "30 min clear";
    } else if (kind === "LOCKOUT") {
        title = "Paid requests · Concurrency limit";
        const { accounts } = data;
        const holds = accounts.reduce((sum, a) => sum + a.holds, 0);
        const oldest =
            Math.min(...incident.start.accounts.map((a) => a.oldest)) * 1000;
        const at = closed ? incident.peakAt : (options?.now ?? Date.now());
        if (!closed) timing = `${duration(at - openedAt)} ongoing`;
        details.push(
            `**${count(accounts.length, "account")} affected** · ${count(holds, "hold")} at least 15 min old${closed ? " at peak" : ""}`,
            "",
            "**Timeline**",
            `${time(oldest)} · Oldest hold began`,
            `${time(openedAt)} · Possible lockout detected`,
        );
        if (accounts.every((a) => a.refusals != null)) {
            const refused = accounts.reduce((sum, a) => sum + a.refusals, 0);
            details.push(
                `${at != null ? `${time(at)} · ` : ""}${closed ? "Peak of " : ""}${count(refused, "refusal")} in 30 min`,
            );
        }
        if (closed) details.push(`${time(closedAt)} · Lockout alert cleared`);
    } else if (kind === "JOB_STALE") {
        const job = STALE_JOBS[info.job];
        title = `${job.name} · Missing updates`;
        details.push(
            closed
                ? "Fresh update received"
                : `Last update ${duration(info.ageSeconds * 1000)} ago · ${job.effect}`,
        );
    } else return renderCard(key, incident, options);
    const label = closed
        ? "Recovered"
        : modelStatus === "⚪"
          ? "Awaiting data"
          : severe
            ? "Failing"
            : "Degraded";
    const color = closed
        ? 0x639922
        : severe
          ? COLOR.EARLY_ERRORS
          : modelStatus === "⚪"
            ? NEUTRAL
            : modelStatus === "🟡"
              ? AMBER
              : COLOR.DEGRADED;
    // Keep an unusually long identifier intact outside Discord's 256-character title.
    if (model && title.length > 256) {
        title = "Model";
        details.unshift(boldName(model));
    }
    if (recoveredInHistory) details[details.length - 1] += ` in ${timing}`;
    else details.unshift(`${label} · ${timing}`, "");
    return {
        title,
        text: details.join("\n").trimStart(),
        color,
        ping: incident.pinged ?? pings(incident),
    };
}
