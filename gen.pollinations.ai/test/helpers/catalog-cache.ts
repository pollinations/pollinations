import {
    type CommunityModelEnv,
    refreshCommunityCatalog,
} from "../../src/community-models.ts";
import { resetGenerationModelRegistryCache as clearSnapshots } from "../../src/model-registry.ts";

/** Clears the caches and publishes D1's catalog, as the minute cron does. */
export async function resetGenerationModelRegistryCache(
    env: CommunityModelEnv,
) {
    await clearSnapshots(env);
    await refreshCommunityCatalog(env);
}
