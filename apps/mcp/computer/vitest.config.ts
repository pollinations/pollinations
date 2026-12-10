import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { buildSync } from "esbuild";
import { defineConfig } from "vitest/config";

// The real media RPC service with local R2 storage, so `assets publish`
// is exercised end to end.
const mediaScript = buildSync({
    entryPoints: [
        path.join(
            __dirname,
            "../../../media.pollinations.ai/src/media-upload.ts",
        ),
    ],
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:workers", "node:*"],
    tsconfig: path.join(
        __dirname,
        "../../../media.pollinations.ai/tsconfig.json",
    ),
    // The media source imports packages installed in this app, not at the
    // repository root that CI's standalone install does not populate.
    nodePaths: [path.join(__dirname, "node_modules")],
    footer: { js: "export default {};" },
}).outputFiles[0].text;

export default defineConfig({
    plugins: [
        cloudflareTest({
            wrangler: { configPath: "./wrangler.test.jsonc" },
            miniflare: {
                workers: [
                    {
                        name: "media-test",
                        modules: true,
                        script: mediaScript,
                        compatibilityDate: "2025-11-12",
                        compatibilityFlags: ["nodejs_compat"],
                        r2Buckets: ["MEDIA_BUCKET"],
                        bindings: { MAX_FILE_SIZE: "104857600" },
                    },
                ],
                serviceBindings: {
                    MEDIA: { name: "media-test", entrypoint: "MediaUpload" },
                },
            },
        }),
    ],
    test: {
        // Vitest's console interception can deadlock the Workers pool when a
        // handler logs during a file's last RPC (cloudflare/workers-sdk#15719).
        disableConsoleIntercept: true,
        include: ["src/**/*.test.ts"],
    },
});
