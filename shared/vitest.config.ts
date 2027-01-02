import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
    root: fileURLToPath(new URL("../", import.meta.url)),
    resolve: {
        alias: {
            "@shared": fileURLToPath(new URL("./", import.meta.url)),
        },
    },
    test: {
        include: [
            "shared/providers.test.ts",
            "shared/agent-json.test.ts",
            "shared/community-media.test.ts",
            "shared/error.test.ts",
            "shared/http/chat-completion-error.test.ts",
            "shared/db/better-auth.test.ts",
            "shared/image-mime.test.ts",
            "shared/response-bytes.test.ts",
            "shared/mcp-usage.test.ts",
            "shared/registry/model-info.test.ts",
            "shared/model-health.test.ts",
            "shared/video-mime.test.ts",
            "shared/schemas/response-function-items.test.ts",
        ],
    },
});
