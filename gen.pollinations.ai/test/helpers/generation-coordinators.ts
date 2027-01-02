import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";

/**
 * Coordinators missing from `existing` that hold a job. Durable Objects
 * outlive a test within its file, and a finished coordinator's reclaim alarm
 * runs deleteAll(), which replaces its SQLite file. A listing taken during
 * that swap misses the old coordinator and a later one shows it again, empty,
 * so a listing diff alone can report it as new.
 */
export async function newJobCoordinatorIds(
    existing: Iterable<DurableObjectId | string>,
): Promise<DurableObjectId[]> {
    const known = new Set([...existing].map(String));
    const ids: DurableObjectId[] = [];
    for (const id of await listDurableObjectIds(env.GENERATION_COORDINATOR)) {
        if (known.has(String(id))) continue;
        const job = await runInDurableObject(
            env.GENERATION_COORDINATOR.get(id),
            (_coordinator, state) => state.storage.get("job"),
        );
        if (job) ids.push(id);
    }
    return ids;
}
