import { resetStorageBeforeEach } from "@shared/test/reset-storage.ts";
import { expect } from "vitest";

const storageIndependentFiles = [
    "key-edit-values",
    "key-type",
    "model-query",
    "model-search",
    "model-sort",
    "resource-action-error",
    "url-utils",
];

const testPath = expect.getState().testPath;
if (
    !storageIndependentFiles.some((name) =>
        testPath?.endsWith(`/enter.pollinations.ai/test/${name}.test.ts`),
    )
) {
    // Importing cloudflare:test also loads the configured Worker entrypoint.
    const { applyD1Migrations, env } = await import("cloudflare:test");
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    resetStorageBeforeEach({ db: env.DB, kv: [env.KV] });
}
