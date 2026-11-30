import { DurableObject } from "cloudflare:workers";

/** Quest-funded requests one account may run at once. */
export const QUEST_SLOTS = 2;
// A slot whose release never arrives frees itself after this.
const SLOT_MS = 15 * 60_000;

type Slots = Record<string, number>;

/**
 * One per user: the Quest-funded requests running now, by request ID, each
 * with its expiry. The balance only drops when a request settles, so this
 * bounds how many requests one balance check can admit at once.
 */
export class QuestSlots extends DurableObject<CloudflareBindings> {
    /** Takes a slot for `id`, or renews the one it holds. */
    async acquire(id: string): Promise<boolean> {
        const now = Date.now();
        const slots: Slots = Object.fromEntries(
            Object.entries(
                (await this.ctx.storage.get<Slots>("slots")) ?? {},
            ).filter(([slot, expires]) => slot !== id && expires > now),
        );
        if (Object.keys(slots).length >= QUEST_SLOTS) return false;
        slots[id] = now + SLOT_MS;
        await this.ctx.storage.put("slots", slots);
        // Every slot has expired by then.
        await this.ctx.storage.setAlarm(now + SLOT_MS);
        return true;
    }

    async release(id: string): Promise<void> {
        const slots = (await this.ctx.storage.get<Slots>("slots")) ?? {};
        delete slots[id];
        await this.ctx.storage.put("slots", slots);
    }

    async alarm(): Promise<void> {
        await this.ctx.storage.deleteAll();
    }
}
