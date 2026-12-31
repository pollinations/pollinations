import {
    AMBER,
    COLOR,
    D1_SLOW_MS,
    duration,
    HOLD_LIMIT,
    HOLD_TTL_SECONDS,
    lasted,
    MEMORY_SEVERE_KILLS,
    MEMORY_SEVERE_MS,
    MEMORY_WORKERS,
    modelOf,
    NEUTRAL,
    NO_PROVIDER,
    pings,
    renderCard,
    STALE_JOBS,
    STRANDED_HOLD_SECONDS,
    sampleBadge,
    worseSample,
} from "./rules.js";

const time = (ms) => `<t:${Math.floor(ms / 1000)}:t>`;
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const inline = (value) => `\`${String(value).replace(/[`\r\n]/g, " ")}\``;

const boldName = (value) =>
    `**${value.replace(/[\r\n]/g, " ").replace(/[\\*`_~|<>[\]]/g, "\\$&")}**`;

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
        const accounts =
            failures && sample.failing_callers
                ? ` · ${sample.failing_callers}/${sample.callers} accounts`
                : "";
        line = `${when} · **${rate}% failed** (${failures}/${requests})${accounts} · ${label}`;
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
        if (!route.attempts && !route.excluded) continue;
        const name = internal ? role : `${role} · ${inline(route.provider)}`;
        const parts = [name];
        if (route.failures) {
            parts.push(`${route.failures}/${route.attempts} failed`);
            if (route.error) parts.push(`Last · ${inline(route.error)}`);
        } else if (route.attempts)
            parts.push(`${route.attempts}/${route.attempts} succeeded`);
        if (route.excluded) parts.push(`${route.excluded} excluded (4xx)`);
        const row = `\n　${parts.join(" · ")}`;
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
        ? duration(lasted(incident))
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
        else if (!incident.retired)
            details.push("Waiting for the first sample");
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
            if (burst.error) details.push(`Sample · ${inline(burst.error)}`);
            const traffic = [];
            if (burst.worstOk != null) traffic.push(`${burst.worstOk} served`);
            if (burst.worstSeconds)
                traffic.push(
                    `${count(burst.worstSeconds, "second")} with errors`,
                );
            if (traffic.length) details.push(traffic.join(" · "));
            const other = burst.failures - burst.d1 - burst.r2;
            const causes = [
                burst.d1 && `${burst.d1} database`,
                burst.r2 && `${burst.r2} storage`,
                other && `${other} other`,
            ].filter(Boolean);
            details.push(`30 min · ${causes.join(" · ")}`);
            if (burst.route && burst.route !== "/*")
                details.push(`Top route · ${inline(burst.route)}`);
            if (kind === "D1_PRESSURE" || closed)
                details.push(
                    `${count(burst.bursts, "bad minute")} · Last ${time(burst.lastAt)}`,
                );
            else
                timing = `Last bad minute ${time(burst.lastAt)} · ${count(burst.bursts, "bad minute")}`;
        }
        if (info.overloads)
            details.push(
                `${inline("D1_OVERLOADED")} · ${count(info.overloads, "call")} in 3 min`,
            );
        if (info.slow)
            details.push(
                `Mean latency ≥${D1_SLOW_MS} ms for consecutive minutes`,
            );
    } else if (kind === "MEMORY_EXCEEDED") {
        const worker = (
            data.script
                ? `${MEMORY_WORKERS[data.script]} Durable Object`
                : MEMORY_WORKERS[data.worker]
        ).replace(/^./, (c) => c.toUpperCase());
        title = `${worker} · Memory limit exceeded`;
        details.push(
            `**${closed ? "Peak · " : ""}${count(data.kills, "invocation")} killed in 30 min**`,
        );
        details.push(
            `${inline("1102")} Worker exceeded resource limits`,
            `128 MB limit · Last failure ${time(info.lastAt)}`,
        );
        if (data.script) details.push(`Namespace · ${inline(data.worker)}`);
        const versions = data.versions.slice(0, 3);
        if (versions.length)
            details.push(`Version · ${versions.map(inline).join(" · ")}`);
        if (incident.escalatedAt != null)
            details.push(
                `${time(incident.escalatedAt)} · ${MEMORY_SEVERE_KILLS}+ kills in ${duration(MEMORY_SEVERE_MS)}`,
            );
        if (closed) {
            details.push(`${time(openedAt)} → ${time(closedAt)} · ${timing}`);
            timing = "30 min clear";
        }
    } else if (kind === "LOCKOUT") {
        title = "Paid requests · Concurrency limit";
        // The most refused first, steady while the D1 checks take turns.
        const accounts = data.accounts.toSorted(
            (a, b) =>
                (b.refusals ?? -1) - (a.refusals ?? -1) ||
                a.user_id.localeCompare(b.user_id),
        );
        // Only the ten most refused accounts are returned. Others can still
        // have old holds. Keep the known counts and mark partial totals.
        const measured = accounts.filter((a) => a.refusals != null);
        const partial = measured.length < accounts.length;
        const refused = measured.reduce((sum, a) => sum + a.refusals, 0);
        const holds = accounts.reduce((sum, a) => sum + a.holds, 0);
        const oldest =
            Math.min(...incident.start.accounts.map((a) => a.oldest)) * 1000;
        const at = closed ? incident.peakAt : (options?.now ?? Date.now());
        if (!closed) timing = `${duration(at - openedAt)} ongoing`;
        details.push(
            `**${count(accounts.length, "account")} affected** · ${count(holds, "hold")} aged ${STRANDED_HOLD_SECONDS / 60}–${HOLD_TTL_SECONDS / 60} min${closed ? " at peak" : ""}`,
            `${inline("429 CONCURRENCY_LIMIT")} · Limit of ${HOLD_LIMIT} concurrent paid requests per account`,
        );
        for (const account of accounts.slice(0, 3)) {
            if (!account.user_id) continue;
            const result =
                account.refusals == null
                    ? "Refusal count unavailable"
                    : count(account.refusals, "refusal");
            details.push(
                `${inline(account.user_id)} · ${count(account.holds, "hold")} since ${time(account.oldest * 1000)} · ${result}`,
            );
        }
        if (accounts.length > 3)
            details.push(`+${accounts.length - 3} more accounts`);
        details.push(
            "",
            "**Timeline**",
            `${time(oldest)} · Oldest hold began`,
            `${time(openedAt)} · Possible lockout detected`,
        );
        if (measured.length) {
            const prefix = partial ? "At least " : closed ? "Peak of " : "";
            details.push(
                `${at != null ? `${time(at)} · ` : ""}${prefix}${count(refused, "refusal")} in 30 min`,
            );
        } else details.push("Holds still active · No current refusal counts");
        if (closed) details.push(`${time(closedAt)} · Lockout alert cleared`);
    } else if (kind === "JOB_STALE") {
        const job = STALE_JOBS[info.job];
        title = `${job.name} · Missing updates`;
        details.push(
            closed
                ? "Fresh update received"
                : `${info.ageSeconds >= 86400 ? "No update in the last day" : `Last update ${duration(info.ageSeconds * 1000)} ago`} · Limit ${duration(job.maxSeconds * 1000)} · ${job.effect}`,
        );
    } else return renderCard(key, incident, options);
    const label = closed
        ? (incident.retired ?? "Recovered")
        : modelStatus === "⚪"
          ? "Awaiting data"
          : severe
            ? "Failing"
            : "Degraded";
    const color = closed
        ? incident.retired
            ? NEUTRAL
            : 0x639922
        : severe
          ? COLOR.EARLY_ERRORS
          : modelStatus === "⚪"
            ? NEUTRAL
            : modelStatus === "🟡"
              ? AMBER
              : COLOR.DEGRADED;
    const note = options?.lines?.at(-1)?.text;
    if (note && !model) details.push(`**AI note** · ${note}`);
    // Keep an unusually long identifier intact outside Discord's 256-character title.
    if (model && title.length > 256) {
        title = "Model";
        details.unshift(boldName(model));
    }
    if (recoveredInHistory) {
        // Model windows end at minute boundaries, even when cron runs late.
        const firstMinute = Math.floor(openedAt / 60_000) * 60_000;
        details[details.length - 1] +=
            ` in ${duration(closedAt - firstMinute)}`;
    } else details.unshift(`${label} · ${timing}`, "");
    return {
        title,
        text: details.join("\n").trimStart(),
        color,
        ping: incident.pinged ?? pings(incident),
    };
}
