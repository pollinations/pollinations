// Classic text is paused (15 Dec 2026): every request gets a 503 and no reply
// reaches gen. To resume, set `main` back to "src/index.js" in wrangler.toml
// and deploy.

// Durable Object classes must be exported by the Worker's main module
export { IpSlot } from "../../../shared/ip-slot.js";
export { DailyQuota } from "./daily-quota.js";

export const PAUSED =
    "The legacy text API is paused. Use https://gen.pollinations.ai with a free key from https://enter.pollinations.ai/?ref=text";

export default {
    fetch: () =>
        new Response(PAUSED, {
            status: 503,
            headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-store",
            },
        }),
};
