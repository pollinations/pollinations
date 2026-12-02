import { DurableObject } from "cloudflare:workers";

export const MAX_RUNNING_PER_USER = 8;
// Gen buys at most ten minutes per start. Include startup and the Azure
// expiry sweep when the provider accepted a request but its reply was lost.
const UNCERTAIN_START_MS = 20 * 60_000;
type Slot = { sandboxId: string | null; expires: number; confirmed: boolean };

// Each owner has one object across both providers and all edge locations.
export class SandboxCapacity extends DurableObject<CloudflareBindings> {
    private inventory = Promise.resolve();
    private checking = 0;

    async reserve(
        sandboxId: string | null,
        inventoryFor: (
            known: string[],
        ) => Promise<{ running: string[]; stopped: string[] }>,
    ) {
        if (this.checking >= MAX_RUNNING_PER_USER) return null;
        this.checking++;
        // Take each inventory snapshot after the previous admission. Provider
        // starts run in parallel once their reservations are durable.
        const check = this.inventory.then(async () => {
            const kv = this.ctx.storage.kv;
            const known = new Map(
                [...kv.list<Slot>()].filter(
                    ([, slot]) => slot.confirmed && slot.expires > Date.now(),
                ),
            );
            const inventory = await inventoryFor([
                ...new Set(
                    [...known.values()].flatMap((slot) =>
                        slot.sandboxId ? [slot.sandboxId] : [],
                    ),
                ),
            ]);
            const occupied = new Set(inventory.running);
            const now = Date.now();
            for (const [ticket, slot] of kv.list<Slot>()) {
                if (
                    slot.expires <= now ||
                    (known.has(ticket) &&
                        slot.sandboxId &&
                        inventory.stopped.includes(slot.sandboxId))
                ) {
                    kv.delete(ticket);
                } else {
                    occupied.add(slot.sandboxId ?? ticket);
                }
            }
            if (
                occupied.size >= MAX_RUNNING_PER_USER &&
                !(sandboxId && occupied.has(sandboxId))
            )
                return null;
            const ticket = crypto.randomUUID();
            kv.put(ticket, {
                sandboxId,
                expires: now + UNCERTAIN_START_MS,
                confirmed: false,
            } satisfies Slot);
            return ticket;
        });
        this.inventory = check.then(
            () => {},
            () => {},
        );
        try {
            return await check;
        } finally {
            this.checking--;
        }
    }

    finish(ticket: string, sandboxId: string | null) {
        const kv = this.ctx.storage.kv;
        if (!sandboxId) {
            kv.delete(ticket);
            return;
        }
        this.stopped(sandboxId);
        kv.put(ticket, {
            sandboxId,
            expires: Date.now() + UNCERTAIN_START_MS,
            confirmed: true,
        } satisfies Slot);
    }

    stopped(sandboxId: string) {
        for (const [ticket, slot] of this.ctx.storage.kv.list<Slot>()) {
            if (slot.confirmed && slot.sandboxId === sandboxId)
                this.ctx.storage.kv.delete(ticket);
        }
    }
}
