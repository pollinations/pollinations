import { withTimeout } from "./delivery.js";
import { AMBER, COLOR, GREEN, NEUTRAL } from "./rules.js";

// Use the card's final colour, including the model sample and burst rules.
export const severity = {
    [COLOR.GEN_DOWN]: "critical",
    [COLOR.DEGRADED]: "degraded",
    [AMBER]: "warning",
    [NEUTRAL]: "unknown",
    [GREEN]: "resolved",
};

const endpoint =
    "https://api.europe-west2.gcp.tinybird.co/v0/events?name=infra_watch_event&wait=true";

// Best effort. An ambiguous retry could duplicate an append. Never log the
// response body or let an analytics failure interfere with alert delivery.
export async function appendIncidents(token, events) {
    try {
        await withTimeout(5000, async (signal) => {
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { authorization: `Bearer ${token}` },
                redirect: "manual",
                signal,
                body: events.map((row) => JSON.stringify(row)).join("\n"),
            });
            if (response.status !== 200) throw new Error();
            const { successful_rows, quarantined_rows } = await response.json();
            if (successful_rows !== events.length || quarantined_rows !== 0)
                throw new Error();
        });
    } catch {
        console.error("Infra Watch incident append failed");
    }
}
