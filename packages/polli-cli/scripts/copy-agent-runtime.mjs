import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDirectory = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(packageDirectory, "src", "lib", "agent-runtime.bundle.mjs");
const target = join(packageDirectory, "dist", "agent-runtime.bundle.mjs");
if (!existsSync(source)) {
    throw new Error(
        "src/lib/agent-runtime.bundle.mjs is missing; run `npm run bundle:agent-runtime` first",
    );
}
copyFileSync(source, target);
console.log(`Copied agent runtime bundle to ${target}`);
