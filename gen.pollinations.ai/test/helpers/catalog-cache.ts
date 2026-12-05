import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import {
    type CommunityModelEnv,
    communityCatalog,
} from "../../src/community-models.ts";
import { resetGenerationModelRegistryCache as clearSnapshots } from "../../src/model-registry.ts";

export async function startCatalogInterval(env: CommunityModelEnv) {
    const stub = communityCatalog(env);
    await runInDurableObject(stub, (_, state) =>
        state.storage.delete("retryAt"),
    );
    await evictDurableObject(stub);
}

export async function resetGenerationModelRegistryCache(
    env: CommunityModelEnv,
) {
    await clearSnapshots(env);
    await startCatalogInterval(env);
}
