// The community monitor applies Thomas's rules,
// picks this cycle's incidents and keeps their quiet periods, and draws each
// one's card; one AI call only sorts them into posts and writes a sentence
// under each. No Cloudflare imports, so it is testable with plain Node.
import { mismatchCard } from "./compact.js";
import { AMBER, panel } from "./rules.js";

// Traffic and fallbacks are read over the last 4 hours.
export const WINDOW_MINUTES = 240;
// The agent's calls per UTC day. The half-hourly cycle already allows no
// more; this is a second spending guard on purpose, kept in case the
// cycle ever runs more often.
export const AGENT_DAILY_LIMIT = 48;
const DAY_MS = 24 * 60 * 60 * 1000;
// A told incident stays quiet this long: a failing model per model and
// error, a listing change per model, a fallback notice per model and
// fallback, a mismatch per model and reported name, score gaps per weekly
// eval run.
export const QUIET_MS = {
    stream: DAY_MS,
    listings: DAY_MS,
    fallback: 7 * DAY_MS,
    mismatch: 7 * DAY_MS,
    gaps: 7 * DAY_MS,
    unpublish: 7 * DAY_MS,
};
// Thomas's thresholds: a model leans on its fallbacks from this many
// rescues and this share of its successes; one failure on this many
// owners' models at once is gen's. A fallback notice names this many.
const MIN_RESCUED = 10;
const MIN_RESCUED_SHARE = 0.25;
const SHARED_OWNERS = 3;
const VIA_SHOWN = 3;

export const COMMUNITY_PROMPT = `You write the Pollinations community model monitor's Discord posts. You get this cycle's incidents as JSON; code has already decided each one is worth telling. Answer with one JSON object holding one line per incident id, like {"1": "..."}.

Each line goes under its incident's card, to the audience its "to" names. Code draws the incident's card above your line, with its title, models, errors and counts, so never repeat them: write one short sentence on what it means and what to do next. Never add models, numbers or links.
- stream: a model's own answers failed the probe the same way twice in a row (a broken stream, a server error, a timeout or an invalid answer); its publisher should fix their endpoint.
- shared: models that worked failed the same way at once across many publishers, likely gen's own fault.
- fallback: a model leans on its fallbacks; "private" fallbacks are never named.
- mismatch: a model's answers reported a different model name than its listing requests, in two of its probes in a row. The name is what the publisher's upstream reported, so word it as evidence, like "the publisher reported this name for requests configured as the requested model", and never say which model actually ran. It goes to the maintainers: say whether it looks like naming or a different model, for them to check before telling the publisher.
- listings: one publisher's models newly filtered out of /models for low health, or back; filtered models stay callable by their exact ID.
- unpublish: no call to a public model succeeded for a week, so Enter will make it private on the date shown unless one does; its publisher should fix their endpoint, and can publish it again later.
- gaps: in this week's eval, community models scored clearly below the official model they are named after. It is statistical evidence, not proof: say a maintainer should confirm each with the fingerprint tool before anyone else is told.
Code posts each incident as its own message, its card above your line, pings its publisher and points them to their dashboard.`;

// The public community models gen's reliability filter leaves out of the
// default listing, by gen's own verdict: 80% or less, or hidden and not yet
// back above 85%. Agents aside. Null while no community model has a known
// rate: then nothing can be judged.
export function filteredModels(all) {
    const models = all.filter((m) => m.community && !m.agent);
    if (!models.some((m) => m.health?.success_rate != null)) return null;
    return models.filter((m) => m.health?.listed === false);
}

// Since the last day: the models newly filtered, and those filtered then
// that are listed again now. One gone from both lists isn't back.
export function listingChanges(before, filtered, shown) {
    const was = new Set(before);
    const changes = (models) =>
        models.map((m) => ({ model: m.name, health: m.health?.success_rate }));
    return {
        newly: changes(filtered.filter((m) => !was.has(m.name))),
        back: changes(shown.filter((m) => was.has(m.name))),
    };
}

// A model id as owners know it, and its owner: the GitHub username in it.
// Posts list owners in `owners`, which delivery pings.
const short = (id) => id.replace(/^community\//, "");
const ownerOf = (id) => short(id).split("/")[0];

// `quiet` keys: a model and its failure, a model and a listing change, a
// model and a fallback, or a model and the id of the name its upstream
// reported.
export const streamKey = (model, error) => `stream ${model} ${error}`;
const listingKey = (model, list) => `listings ${list} ${model}`;
export const fallbackKey = (model, via) => `fallback ${model} ${via}`;
export const mismatchKey = (model, id) => `mismatch ${model} ${id}`;

// Names compare as the old monitor compared them: lowercase, without a
// provider prefix or a trailing :free, :paid, -latest, -preview or date;
// they agree when one contains the other. Naming styles don't count either:
// a gateway's trailing " - 4", "5p3" for 5.3, and separators.
const NAME_SUFFIX = /(:free|:paid|-latest|-preview|-\d{8}|-\d{4}-\d{2}-\d{2})$/;
export function servedName(name) {
    let base = String(name)
        .toLowerCase()
        .replace(/\s+-\s+\d+$/, "")
        .split("/")
        .pop();
    while (NAME_SUFFIX.test(base)) base = base.replace(NAME_SUFFIX, "");
    return base.replace(/(\d)p(\d)/g, "$1.$2").replace(/[^a-z0-9]/g, "");
}
// A listing that asks for "auto" is a router: it reports the model it
// picked, by design.
const agree = (a, b) => {
    const [x, y] = [servedName(a), servedName(b)];
    return x === "auto" || x.includes(y) || y.includes(x);
};
// Both names come from owners' servers: backticks and control characters
// are dropped, so a name can't break a post, and a URL, an IP address or
// anything shaped like a hostname is hidden, so an upstream's address is
// never told.
const ADDRESS = new RegExp(
    [
        String.raw`[a-z][\w+.-]*://\S*`, // a URL
        String.raw`\[?(?:[\da-f:.]*::[\da-f:.]*|(?:[\da-f]{1,4}:){7}[\da-f]{1,4})\]?`, // IPv6
        String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`, // IPv4
        String.raw`\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b`, // a hostname
    ].join("|"),
    "gi",
);
const printable = (name) =>
    String(name)
        .replace(/[`\p{Cc}]/gu, "")
        .replace(ADDRESS, "[host]");
// A reported name as it came, kept as a short FNV-1a hash: two names that
// read the same once their addresses are hidden are still different names,
// and the name itself is never stored.
const nameId = (name) => {
    let hash = 0x811c9dc5;
    for (const c of String(name))
        hash = Math.imul(hash ^ c.codePointAt(0), 0x01000193);
    return (hash >>> 0).toString(36);
};

// Each model of the catalog's `names` whose upstream last reported a
// different model than the one asked for, with how many of its probes in a
// row reported that name, after one cycle's `rows` (index.js `reported`).
// As in the old monitor, a model not probed keeps its run, however long the
// gap; a probe reporting the asked-for model ends it, and another name
// starts it again.
//
// Like the old monitor's, only probed models are checked, and probes skip
// busy models whose traffic succeeds, so such a model reporting another
// name goes unchecked while it stays busy. Answers from a fallback, answers
// without a model name and image models are never checked.
export function servedStreaks(rows, seen, names) {
    const next = Object.fromEntries(
        Object.entries(seen ?? {}).filter(([model]) => names.has(model)),
    );
    for (const { model, declared, served } of rows) {
        const id = nameId(served);
        if (agree(declared, served)) delete next[model];
        else
            next[model] = {
                declared: printable(declared),
                served: printable(served),
                id,
                streak: next[model]?.id === id ? next[model].streak + 1 : 1,
            };
    }
    return next;
}

// This cycle's fresh text probes that their model answered itself with a
// model name, each beside the upstream model its proxy listing asks for, as
// the old monitor read it from D1 (index.js proxyListings).
export function reported(probes, proxies) {
    const declared = new Map(proxies.map((p) => [p.model, p.declared]));
    return probes
        .filter(
            (p) =>
                p.servedModel &&
                p.modelUsed === p.model &&
                declared.has(p.model),
        )
        .map((p) => ({
            model: p.model,
            declared: declared.get(p.model),
            served: p.servedModel,
        }));
}

// Enter's no-success warnings on public listings
// (enter.pollinations.ai/src/services/community-model-health.ts), each with
// the endpoint and warning that key its ping, and when the model is made
// private: NO_SUCCESS_GRACE_MS after hidden_at (seconds), 7 days repeated
// here.
export function noSuccessWarnings(proxies) {
    return proxies
        .filter(
            (p) =>
                p.hidden_by === "health" &&
                p.hidden_reason === "no_success" &&
                (p.visibility === "public" ||
                    p.pending_visibility === "public"),
        )
        .map((p) => ({
            id: p.id,
            model: p.model,
            since: p.hidden_at,
            unpublishAt: new Date(
                (p.hidden_at + 7 * 86_400) * 1000,
            ).toISOString(),
        }));
}

// This cycle's incidents, each with an id, where it goes, the owners it
// pings and the quiet keys it starts once told, and the pending shared
// failures and fallback notices to keep for the next cycle. `schedule` holds
// each model's last probe and the one before; `rows` gen's status rows for
// regular traffic over WINDOW_MINUTES; `quiet` when each key was told;
// `pending` last cycle's pending incidents; `served` each model's run of
// reported names; `listings` the day's listing changes or null; `warnings`
// Enter's no-success warnings (noSuccessWarnings).
export function incidents({
    catalog,
    rows,
    schedule,
    quiet,
    pending = {},
    served = {},
    listings,
    evals = [],
    warnings = [],
    now,
}) {
    const named = new Set(catalog.map((m) => m.name));
    const images = new Set(
        catalog.filter((m) => m.category === "image").map((m) => m.name),
    );
    const listed = new Set(
        catalog.filter((m) => m.community && !m.agent).map((m) => m.name),
    );
    const told = (key, kind) =>
        now - (quiet[key] ?? Number.NEGATIVE_INFINITY) < QUIET_MS[kind];
    const found = [];
    const add = (incident) =>
        found.push({ id: String(found.length + 1), ...incident });
    const kept = {};

    // What failed in a probe the model answered itself, as its card says
    // it: its broken stream, a server error, no answer in time, or an answer
    // without the probe's text or a valid image. Null when it passed or gen
    // refused the probe (4xx): that says nothing of the model.
    const failed = (model, p) => {
        if (!p || (p.modelUsed && p.modelUsed !== model)) return null;
        if (p.status === "PROTOCOL") return p.protocolError;
        if (p.status === "ERR") return "no answer in time";
        if (p.status === "INVALID")
            return images.has(model)
                ? "answer without a valid image"
                : "answer without the requested text";
        return p.status >= 500 ? `HTTP ${p.status}` : null;
    };
    const failing = Object.entries(schedule).filter(
        ([model, s]) => listed.has(model) && failed(model, s),
    );

    // One error on 3 or more owners' models probed in the last 4 hours, each
    // passing the probe before with its own answer, is gen's: the
    // maintainers' incident, and none of those owners'. A model broken
    // before, never probed before, or saved by a fallback (or with no
    // attribution) is never counted: owners' endpoints that stay broken often
    // fail alike without gen at fault. Each model it counted stays in it,
    // and out of its owner's incidents, while its latest probe breaks the
    // same way: a long outage stays the maintainers', told again with all
    // its models after their quiet day. Incidents saved with `probes` came
    // from a rule that counted models broken before, and are dropped.
    const worked = (model, s) =>
        s?.before?.status === 200 && s.before.modelUsed === model;
    const held = new Map();
    for (const p of Object.values(pending))
        if (p.kind === "shared")
            for (const model of p.models ?? [])
                if (
                    listed.has(model) &&
                    failed(model, schedule[model]) === p.error
                )
                    held.set(p.error, [...(held.get(p.error) ?? []), model]);
    const recent = Map.groupBy(
        failing.filter(
            ([model, s]) =>
                worked(model, s) && now - s.lastAt < WINDOW_MINUTES * 60_000,
        ),
        ([model, s]) => failed(model, s),
    );
    const gens = new Set();
    for (const error of new Set([...recent.keys(), ...held.keys()])) {
        const fresh = (recent.get(error) ?? []).map(([m]) => m);
        const formed = new Set(fresh.map(ownerOf)).size >= SHARED_OWNERS;
        const models = [
            ...new Set([...(held.get(error) ?? []), ...(formed ? fresh : [])]),
        ];
        if (!models.length) continue;
        for (const model of models) gens.add(model);
        kept[`shared ${error}`] = { kind: "shared", error, models };
        if (models.some((m) => !told(streamKey(m, error), "stream")))
            add({
                kind: "shared",
                to: "maintainers",
                error,
                models,
                owners: [],
                quiet: models.map((m) => streamKey(m, error)),
            });
    }

    // The same error twice in a row on the model's own answers, told again
    // only once a probe after the last telling still finds it: probes back
    // off for up to 6 days, so the quiet day alone would repeat stale ones.
    // A told probe is marked `told` until the next probe replaces it. Both
    // probes must be from after these cards shipped: older ones have no `at`.
    for (const [model, s] of failing) {
        const error = failed(model, s);
        const key = streamKey(model, error);
        if (
            gens.has(model) ||
            s.told ||
            !s.before?.at ||
            failed(model, s.before) !== error ||
            told(key, "stream") ||
            s.lastAt <= (quiet[key] ?? Number.NEGATIVE_INFINITY)
        )
            continue;
        add({
            kind: "stream",
            to: "community",
            model,
            error,
            owners: [ownerOf(model)],
            quiet: [key],
        });
    }

    // A listed model whose fallbacks rescued enough of its successes. Each
    // of its fallbacks is kept, by its own id, as a pending pair from when
    // it qualifies until it is told, so a notice outlives the 4-hour window
    // and a new fallback joins an untold one. A fallback that isn't public
    // when the notice goes out is unnamed there.
    for (const r of rows) {
        const rescued = r.fallback_rescues;
        if (!r.is_rollup || !listed.has(r.model)) continue;
        if (rescued < MIN_RESCUED || rescued < MIN_RESCUED_SHARE * r.status_2xx)
            continue;
        rows.filter(
            (v) =>
                v.model === r.model &&
                !v.is_rollup &&
                v.fallback_used &&
                v.fallback_rescues > 0,
        )
            .sort((a, b) => b.fallback_rescues - a.fallback_rescues)
            .slice(0, VIA_SHOWN)
            .forEach((v) => {
                kept[fallbackKey(r.model, v.model_used)] = {
                    kind: "fallback",
                    model: r.model,
                    via: v.model_used,
                    rescued: v.fallback_rescues,
                    total: rescued,
                    successes: r.status_2xx,
                    at: now,
                };
            });
    }
    for (const [key, p] of Object.entries(pending))
        if (p.kind === "fallback" && !(key in kept) && listed.has(p.model))
            kept[key] = p;
    for (const [key, p] of Object.entries(kept))
        if (p.kind === "fallback" && told(key, "fallback")) delete kept[key];
    // One notice per model, with a snapshot per window its untold pairs come
    // from: each window's counts stay together, never summed with another's.
    // It holds the VIA_SHOWN oldest pairs, as many as one configuration has,
    // so its card fits a post; pairs piled up while delivery failed and the
    // configuration changed stay pending for the next notice.
    const pairs = Object.entries(kept).filter(([, p]) => p.kind === "fallback");
    for (const [model, all] of Map.groupBy(pairs, ([, p]) => p.model)) {
        const own = all
            .sort(([, a], [, b]) => a.at - b.at || b.rescued - a.rescued)
            .slice(0, VIA_SHOWN);
        const snapshots = [...Map.groupBy(own, ([, p]) => p.at)]
            .sort(([a], [b]) => a - b)
            .map(([at, entries]) => ({
                from: new Date(at - WINDOW_MINUTES * 60_000).toISOString(),
                to: new Date(at).toISOString(),
                rescued: entries[0][1].total,
                successes: entries[0][1].successes,
                via: entries
                    .map(([, p]) => ({
                        model: named.has(p.via) ? p.via : "private",
                        rescued: p.rescued,
                    }))
                    .sort((a, b) => b.rescued - a.rescued),
            }));
        add({
            kind: "fallback",
            to: "community",
            model,
            snapshots,
            owners: [ownerOf(model)],
            quiet: own.map(([key]) => key),
        });
    }

    // A listed model whose upstream reported the same other name in two
    // probes in a row. Its run is the pending state, however old: only a
    // later probe that reports the asked-for model, or another name, or the
    // model leaving the list withdraws it. Telling it starts its run over
    // (index.js), so after its quiet week it is told again only on a new
    // probe, never on old evidence. Told to the maintainers, never its
    // publisher: most mismatches are naming, and a person tells them apart
    // from a swapped model first.
    for (const [model, m] of Object.entries(served)) {
        const key = mismatchKey(model, m.id);
        if (listed.has(model) && m.streak >= 2 && !told(key, "mismatch"))
            add({
                kind: "mismatch",
                to: "maintainers",
                model,
                declared: m.declared,
                served: m.served,
                owners: [],
                quiet: [key],
            });
    }

    // The day's listing changes, one incident per owner with their models.
    // Each model's change stays quiet for the day, so a retry after Discord
    // refused another owner's card pings no one twice.
    const changed = ["newly", "back"]
        .flatMap((list) =>
            (listings?.[list] ?? []).map((m) => [
                list,
                m,
                listingKey(m.model, list),
            ]),
        )
        .filter(([, , key]) => !told(key, "listings"));
    for (const [owner, own] of Map.groupBy(changed, ([, m]) =>
        ownerOf(m.model),
    )) {
        const of = (list) => own.filter(([l]) => l === list).map(([, m]) => m);
        add({
            kind: "listings",
            to: "community",
            newly: of("newly"),
            back: of("back"),
            owners: [owner],
            quiet: own.map(([, , key]) => key),
        });
    }

    // The weekly eval's runs (operations/monitoring/model-evals): community models
    // scored clearly below their namesake, by the Trust tab's rule. Each run
    // is told to the maintainers until delivered, in its first week, never
    // to a publisher: a score is statistical, so a person confirms first.
    for (const run of evals) {
        const key = `gaps ${run.id}`;
        if (
            run.gaps?.length &&
            now - Date.parse(run.date) < QUIET_MS.gaps &&
            !told(key, "gaps")
        )
            add({
                kind: "gaps",
                to: "maintainers",
                run: run.id,
                gaps: run.gaps,
                link: `${EVALS_RUNS}/${run.id}.json`,
                owners: [],
                quiet: [key],
            });
    }

    // Each warning is told to its publisher once, before its date.
    // Keyed by endpoint and warning, so a rename isn't a new warning.
    for (const { id, since, model, unpublishAt } of warnings) {
        const key = `unpublish ${id} ${since}`;
        if (now < Date.parse(unpublishAt) && !told(key, "unpublish"))
            add({
                kind: "unpublish",
                to: "community",
                model,
                unpublishAt,
                owners: [ownerOf(model)],
                quiet: [key],
            });
    }
    return { found, pending: kept };
}

// What the agent reads of an incident: what it says, not who it pings or
// how it is kept quiet.
export const brief = ({ owners, quiet, link, ...incident }) => incident;

// Each incident's card: a title that says it is about community models and
// whose fault it likely is, then its facts, never cut. Posts call a model's
// owner its publisher, as the product does.
const TITLE = {
    stream: "COMMUNITY MODEL BROKEN: PUBLISHER'S ENDPOINT",
    shared: "COMMUNITY MODELS: LIKELY A GEN PROBLEM",
    fallback: "COMMUNITY MODEL RUNNING ON BACKUP",
    listings: "COMMUNITY MODELS HIDDEN OR BACK IN LIST",
    gaps: "COMMUNITY MODELS: SCORE GAP",
    unpublish: "COMMUNITY MODEL FAILING: GOES PRIVATE SOON",
};
// Up to `shown` values under one label, then how many more.
const named = (label, values, shown) => {
    const more = values.length - shown;
    return [
        ...values.slice(0, shown).map((v, n) => [n ? "" : label, v]),
        ...(more > 0 ? [["", `…and ${more} more`]] : []),
    ];
};
const health = (m) =>
    m.health == null
        ? short(m.model)
        : `${short(m.model)} (${Math.round(m.health)}%)`;
// An eval score, 0 to 1, as a whole percent.
const percent = (rate) => `${Math.round(rate * 100)}%`;
// Each run's results, linked under its card, hold all its gaps.
const EVALS_RUNS =
    "https://github.com/pollinations/pollinations/blob/evals/data/runs";
// The error without "stream returned ", so the box stays narrow enough for
// Discord not to wrap it.
const error = (i) => i.error.replace(/^stream returned /, "");
const ROWS = {
    stream: (i) => [
        ["MODEL", short(i.model)],
        ["ERROR", error(i)],
    ],
    shared: (i, shown) => [
        ["ERROR", error(i)],
        [
            "MODELS",
            `${i.models.length} from ${new Set(i.models.map(ownerOf)).size} publishers`,
        ],
        ...named("", i.models.map(short), shown),
    ],
    fallback: (i) => [
        ["MODEL", short(i.model)],
        ...i.snapshots.flatMap((s) => [
            ["WINDOW", `${s.from.slice(11, 16)}–${s.to.slice(11, 16)} UTC`],
            ["RESCUED", `${s.rescued} of ${s.successes} answers`],
            ...s.via.map((v, n) => [
                n ? "" : "BACKUP",
                `${short(v.model)} (${v.rescued})`,
            ]),
        ]),
    ],
    listings: (i, shown) => [
        ...named("HIDDEN", i.newly.map(health), shown),
        ...named("BACK", i.back.map(health), shown),
    ],
    // Some models, like every card, so it always fits; the run's results,
    // linked, have them all.
    gaps: (i, shown) => [
        ...named(
            "MODEL",
            i.gaps.map(
                (g) =>
                    `${short(g.model)} ${percent(g.rate)} vs ${g.twin} ${percent(g.twinRate)}`,
            ),
            shown,
        ),
        ["CHECK", "model-evals/fingerprint.js compare"],
    ],
    unpublish: (i) => [
        ["MODEL", short(i.model)],
        ["PRIVATE ON", `${i.unpublishAt.slice(0, 10)} UTC`],
        ["KEPT BY", "one successful call"],
    ],
};
// Room for the agent's sentence and the footer in Discord's 4,096.
const CARD_MAX = 3500;
// A card names at most this many models in a list; the rest are counted.
// Ids run up to 160 characters (a 39-character owner and a 120-character
// name) and wrap onto rows of their own, so a card names fewer when they
// would take it past CARD_MAX.
const SHOWN = 5;
// A card names SHOWN models in a list, or fewer while it is over CARD_MAX.
// Its link, such as a run's full results, goes under its box, where Discord
// makes it clickable.
const card = (i) => {
    for (let shown = SHOWN; ; shown--) {
        const text = [
            panel(TITLE[i.kind], ROWS[i.kind](i, shown), AMBER, {
                whole: true,
            }),
            ...(i.link ? [`[Full results](${i.link})`] : []),
        ].join("\n");
        if (text.length <= CARD_MAX || shown === 1) return text;
    }
};

// Every community message ends here, the one link it carries.
const MY_MODELS =
    "\n\nPublishers see their models' errors on [My Models](https://enter.pollinations.ai/my-models).";

// The agent reads model ids their owners chose, so it may write no link:
// Markdown escapes are undone as Discord would, Markdown links keep only
// their text, and any word with ":/", ":\\", ":%2f" or "www." is dropped.
const noLinks = (text) =>
    text
        .replace(/\\(?=[^\w\s])/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)?/g, "$1")
        .replace(/\S*(?::(?:[\\/]|%2f)|www\.)\S*/gi, "");

// The agent's sentence stays under the old monitor's 250 characters.
const SENTENCE_MAX = 250;
const clip = (text) =>
    text.length > SENTENCE_MAX
        ? `${text.slice(0, SENTENCE_MAX - 1).trimEnd()}…`
        : text;

// The agent's answer format: a line for each incident, by its id, and
// nothing else. Strict, so the model can't leave an incident out.
export const answerFormat = (found) => ({
    type: "json_schema",
    json_schema: {
        name: "lines",
        strict: true,
        schema: {
            type: "object",
            properties: Object.fromEntries(
                found.map((i) => [i.id, { type: "string" }]),
            ),
            required: found.map((i) => i.id),
            additionalProperties: false,
        },
    },
});

// The agent's messages, one per incident and to its channel: its card, then
// the agent's line for it, which carries no link of its own, and the
// footer. Null unless the answer has a line for every incident. A card
// stays under CARD_MAX and a line under SENTENCE_MAX, and an incident has
// one owner at most, so every message fits Discord.
export function decision(text, found, observedAt = Date.now()) {
    let answer;
    try {
        answer = JSON.parse(text ?? "");
    } catch {
        return null;
    }
    const plan = { community: [], maintainers: [] };
    for (const i of found) {
        const line = answer?.[i.id];
        const words =
            typeof line === "string" ? clip(noLinks(line).trim()) : "";
        if (!words) return null;
        const footer = i.to === "community" ? MY_MODELS : "";
        plan[i.to].push({
            ...(i.kind === "mismatch"
                ? mismatchCard(i, observedAt)
                : {
                      text: `${card(i)}\n${words}${footer}\n\nObserved at <t:${Math.floor(observedAt / 1000)}:f>`,
                      color: AMBER,
                  }),
            owners: i.owners,
            incidents: [i],
        });
    }
    return plan;
}
