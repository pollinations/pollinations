import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

copyFileSync(
    fileURLToPath(new URL("../src/lib/agent-runtime.mjs", import.meta.url)),
    fileURLToPath(new URL("../dist/agent-runtime.mjs", import.meta.url)),
);
