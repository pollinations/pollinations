import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { STAGING_WORKERS } from "../shared/public-urls";
import { HERO_IMAGE_SIZES } from "./src/art-config";
import { NOT_FOUND_META } from "./src/routeMeta";

// Brand SVGs resolve from source rather than dist, matching enter's frontend
// so the two sites can't drift on the wordmark.
const uiBrand = fileURLToPath(
    new URL("../packages/ui/src/brand", import.meta.url),
);

// Static staging preview. Rewrite hard-coded API links before Vite hashes
// the chunks, including links in the SDK and the site's content.
function previewLinks(source: string) {
    return (
        source
            .replaceAll("https://gen.pollinations.ai", STAGING_WORKERS.gen)
            .replaceAll("https://enter.pollinations.ai", STAGING_WORKERS.enter)
            // The SDK has an absolute upload URL. CSP keeps uploads closed until Media is ready.
            .replaceAll(
                "https://media.pollinations.ai",
                "https://media.pollinations.dev",
            )
    );
}

// Resolve the website's public UI entry points to their original modules.
// This preserves route-level splitting and avoids duplicate primitives across
// the package's independently bundled entries. CSS remains the shared build.
const uiSources = {
    "@pollinations/ui": "index.ts",
    "@pollinations/ui/app-user-menu/sdk": "modules/app-user-menu/sdk.ts",
    "@pollinations/ui/gen": "modules/gen/index.ts",
    "@pollinations/ui/markdown": "markdown.ts",
    "@pollinations/ui/wallet": "modules/wallet/index.ts",
};

export default defineConfig({
    test: {
        server: {
            deps: {
                // Apply React deduplication to the linked UI's hook-based primitives.
                inline: [/@ark-ui\/react/, /@zag-js\/react/],
            },
        },
    },
    plugins: [
        {
            name: "website-html",
            transformIndexHtml: {
                order: "pre",
                handler: (html) =>
                    html
                        .replaceAll("__HERO_IMAGE_SIZES__", HERO_IMAGE_SIZES)
                        .replaceAll("__404_TITLE__", NOT_FOUND_META.title)
                        .replaceAll(
                            "__404_DESCRIPTION__",
                            NOT_FOUND_META.description,
                        ),
            },
        },
        // Must run before react() so the generated route tree exists.
        tanstackRouter({ autoCodeSplitting: true }),
        react(),
        tailwindcss(),
        !process.env.VITEST &&
            (process.env.STAGING_WORKERS_DEV
                ? {
                      name: "staging-workers-dev",
                      renderChunk: previewLinks,
                      transformIndexHtml(html) {
                          return previewLinks(html).replace(
                              "<body>",
                              '<body><aside style="position:fixed;bottom:0;left:0;z-index:9999;background:#191919;color:white;font:14px system-ui;padding:6px 12px">Staging · Generation incurs real provider costs <form method="post" action="/auth/logout" style="display:inline;margin-left:10px"><button style="text-decoration:underline" type="submit">Sign out of staging</button></form></aside>',
                          );
                      },
                  }
                : cloudflare()),
    ],
    environments: {
        client: {
            build: { rollupOptions: { input: ["index.html", "404.html"] } },
        },
    },
    resolve: {
        alias: [
            ...Object.entries(uiSources).map(([name, source]) => ({
                find: new RegExp(`^${name}$`),
                replacement: fileURLToPath(
                    new URL(`../packages/ui/src/${source}`, import.meta.url),
                ),
            })),
            { find: "@pollinations/ui/brand", replacement: uiBrand },
        ],
        // Linked UI packages must share the app's SDK auth context.
        dedupe: ["react", "react-dom", "@pollinations/sdk"],
    },
    build: {
        rollupOptions: {
            output: {
                // Markdown needs no manual chunk: it is reachable only from
                // the legal routes, which autoCodeSplitting already splits.
                // A function keeps the worker build from emitting an empty
                // vendor chunk and catches react-dom/client, which the
                // package-name form missed.
                manualChunks(id) {
                    if (
                        /node_modules\/(react|react-dom|scheduler|@tanstack\/(react-router|router-core|history|store|react-store))\//.test(
                            id,
                        )
                    ) {
                        return "vendor";
                    }
                },
            },
        },
    },
});
