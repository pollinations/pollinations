import {
    applyD1Migrations,
    env,
    evictDurableObject,
    listDurableObjectIds,
    runInDurableObject,
} from "cloudflare:test";
import { resetStorageBeforeEach } from "@shared/test/reset-storage.ts";
import { beforeEach } from "vitest";

// Storage is isolated per test file, so every file starts with an empty D1.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
resetStorageBeforeEach({
    db: env.DB,
    kv: [env.KV],
    r2: [env.TEXT_BUCKET, env.TEST_MEDIA_BUCKET],
});

// The generation admission object is global within a deployment. Each test
// starts with its own full budget, even after another test exhausts it.
beforeEach(async () => {
    const namespace = env.GENERATION_AUTH_ADMISSION;
    for (const id of await listDurableObjectIds(namespace)) {
        const stub = namespace.get(id);
        await runInDurableObject(stub, (_, state) => state.storage.deleteAll());
        await evictDurableObject(stub);
    }
});
