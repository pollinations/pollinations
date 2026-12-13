// Discord webhook delivery, and the timeout, write queue and run lease the
// Worker runs on. No Cloudflare imports, so it is testable with plain Node.

const TIMEOUT_MS = 10_000;

// Gives `fn` a signal that aborts after `ms`, and clears the timer once `fn`
// settles. A pending AbortSignal.timeout() keeps the Durable Object running
// until it fires, long after the check itself returned.
export async function withTimeout(ms, fn) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
        return await fn(controller.signal);
    } finally {
        clearTimeout(timer);
    }
}

const withWait = (url) => {
    const u = new URL(url);
    u.searchParams.set("wait", "true");
    return u.toString();
};
const MAX_TRIES = 3;
export const MAX_429_RETRY_AFTER_MS = 120_000;

function readJsonWithSignal(res, signal) {
    if (!res.json) return Promise.resolve(null);
    if (signal.aborted) {
        res.body?.cancel?.().catch?.(() => {});
        return Promise.reject(new Error("timeout"));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            res.body?.cancel?.().catch?.(() => {});
            reject(new Error("timeout"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(res.json()).then(
            (saved) => {
                signal.removeEventListener("abort", onAbort);
                resolve(saved);
            },
            () => {
                signal.removeEventListener("abort", onAbort);
                resolve(null);
            },
        );
    });
}

// Truthy only once Discord accepted the message: the saved message (wait=true
// returns it, with its id and channel), so the card can be edited and linked
// later. Retries a 429 once Discord's cooldown has passed (bounded so a bad
// header can never wedge the run lease), and 5xx/network errors after at most
// 5 seconds.
export async function send(
    url,
    body,
    { fetchImpl = fetch, sleep, timeoutMs = TIMEOUT_MS } = {},
) {
    const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
        let res;
        try {
            // wait=true: Discord answers only after the message is saved.
            // Keep body consumption inside withTimeout so a stalled 200 body
            // cannot hang the exclusive() run lease indefinitely.
            const outcome = await withTimeout(timeoutMs, async (signal) => {
                const r = await fetchImpl(withWait(url), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                    redirect: "error",
                    signal,
                });
                if (r?.ok) {
                    const saved = await readJsonWithSignal(r, signal);
                    return { done: true, value: saved ?? true };
                }
                await r?.body?.cancel?.().catch?.(() => {});
                return { done: false, res: r };
            });
            if (outcome.done) return outcome.value;
            res = outcome.res;
        } catch {
            res = null;
        }
        if (res && res.status < 500 && res.status !== 429) return false;
        if (attempt === MAX_TRIES) break;
        const header = res?.headers?.get?.("retry-after");
        const retryAfter = header == null ? Number.NaN : Number(header);
        const ms = Number.isFinite(retryAfter)
            ? Math.max(0, retryAfter * 1000)
            : 1000 * attempt;
        await wait(
            res?.status === 429
                ? Math.min(ms, MAX_429_RETRY_AFTER_MS)
                : Math.min(ms, 5000),
        );
    }
    return false;
}

// Pinged on alerts that need a person: thomash, elliot.
export const MAINTAINERS = ["304378879705874432", "884468469452656732"];

// Community model owners' GitHub usernames to Discord ids: `linked`, the
// [username, id] pairs of the Discord accounts publishers linked on Enter,
// over OWNER_DISCORD_IDS, a JSON map, for those who linked none. Usernames
// are matched without case, and only a string of digits is an id: nothing
// else is ever turned into a mention. An unreadable map is empty, and an
// owner with no id is named instead.
export function discordIds(json, linked = []) {
    let listed = [];
    try {
        listed = Object.entries(JSON.parse(json ?? "{}"));
    } catch {
        console.error("OWNER_DISCORD_IDS is not a JSON object");
    }
    return Object.fromEntries(
        [...listed, ...linked]
            .filter(
                ([, id]) => typeof id === "string" && /^\d{17,20}$/.test(id),
            )
            .map(([name, id]) => [name.toLowerCase(), id]),
    );
}

// Owners above a community post: one with a known Discord id is pinged,
// anyone else is named by GitHub username.
function mention(owners, ids) {
    // Own keys only: a name like "constructor" is no id.
    const id = (name) =>
        Object.hasOwn(ids, name.toLowerCase()) ? ids[name.toLowerCase()] : null;
    return {
        content: owners.map((o) => (id(o) ? `<@${id(o)}>` : o)).join(" "),
        users: [...new Set(owners.map(id).filter(Boolean))],
    };
}

// A webhook body: the alert as a coloured embed, mentions outside it, since
// Discord never pings from inside an embed. An alert that pings pings the
// maintainers; a community card its `owners`. parse: [] blocks @everyone,
// roles and any user not listed.
export function payload(
    { text, ping, color, owners = [] },
    maintainers,
    ids = {},
) {
    const { content, users } = ping
        ? {
              content: maintainers.map((id) => `<@${id}>`).join(" "),
              users: maintainers,
          }
        : mention(owners, ids);
    return {
        content,
        embeds: [{ description: text, color }],
        allowed_mentions: { parse: [], users },
    };
}

// Replaces the content of a message this webhook posted, or deletes it when
// there is no body; a message already gone counts as deleted. One try: a
// failed edit is written again on a later check.
export async function edit(url, id, body, { fetchImpl = fetch } = {}) {
    const u = new URL(url);
    u.search = "";
    u.pathname += `/messages/${id}`;
    try {
        const res = await withTimeout(TIMEOUT_MS, (signal) =>
            fetchImpl(
                u,
                body
                    ? {
                          method: "PATCH",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify(body),
                          redirect: "error",
                          signal,
                      }
                    : { method: "DELETE", redirect: "error", signal },
            ),
        );
        res.body?.cancel();
        return res.ok || (!body && res.status === 404);
    } catch {
        return false;
    }
}

// Runs tasks one after another in the background: the caller never waits,
// and a failed task is logged without stopping the ones queued after it.
export function serial() {
    let tail = Promise.resolve();
    return (task) => {
        tail = tail
            .then(task)
            .catch((error) =>
                console.error(`background task failed: ${error.message}`),
            );
        return tail;
    };
}

// Runs `fn` unless a previous run is still in flight; returns null when
// skipped. The lease never expires early: every network call in a run has a
// timeout, so a run always finishes, and an expired lease would let two runs
// send and write state at once.
export function exclusive() {
    let running = false;
    return async (fn) => {
        if (running) return null;
        running = true;
        try {
            return await fn();
        } finally {
            running = false;
        }
    };
}
