import { DurableObject } from "cloudflare:workers";

// Nov 20–30, 2026 UTC: the production route peaked at an estimated 10
// attempts/minute (Cloudflare HTTP analytics) and 7 codes/minute (Tinybird).
export const DEVICE_CODE_REQUESTS_PER_MINUTE = 20;

export class DeviceCodeBudget extends DurableObject {
    private expirations =
        this.ctx.storage.kv.get<number[]>("expirations") ?? [];

    /** Reserve one request, or return the seconds until capacity is available. */
    reserve(): number {
        const now = Date.now();
        this.expirations = this.expirations.filter((expiry) => expiry > now);
        if (this.expirations.length >= DEVICE_CODE_REQUESTS_PER_MINUTE) {
            return Math.ceil((this.expirations[0] - now) / 1000);
        }

        this.expirations.push(now + 60_000);
        this.ctx.storage.kv.put("expirations", this.expirations);
        return 0;
    }
}
