import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const cliDirectory = fileURLToPath(new URL("../", import.meta.url));
const enterDirectory = fileURLToPath(
    new URL("../../../enter.pollinations.ai/", import.meta.url),
);
const outputFile = fileURLToPath(
    new URL("../src/lib/agent-runtime.mjs", import.meta.url),
);

// Keep this in sync with enter.pollinations.ai/scripts/code-agent-sdk.mjs.
// The runtime bundle is built once here so the CLI ships the same hosted
// runtime without asking users to install the AI SDK separately.
const result = await build({
    absWorkingDir: enterDirectory,
    stdin: {
        contents: `
export { default } from "./src/services/code-agent-runtime.js";
export * from "ai";
export * from "@ai-sdk/openai-compatible";
`,
        resolveDir: enterDirectory,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    metafile: true,
    nodePaths: [`${cliDirectory}node_modules`],
});

for (const { imports } of Object.values(result.metafile.outputs)) {
    if (imports.length) {
        throw new Error("Code agent runtime must not contain external imports");
    }
}

mkdirSync(new URL("../src/lib/", import.meta.url), { recursive: true });
writeFileSync(outputFile, result.outputFiles[0].text);
