import { defineConfig } from "tsup";

export default defineConfig({
    entry: ["src/index.ts"],
    format: ["esm"],
    target: "node20",
    outDir: "dist",
    clean: true,
    dts: true,
    sourcemap: true,
    splitting: false,
    loader: { ".md": "text", ".sh": "text" },
    noExternal: [],
    // The generated production-runtime bundle (a 1.2 MB string constant) is
    // shipped as its own file and loaded lazily by `polli agents run`, so it
    // stays out of the main CLI bundle that every command pays to parse.
    external: [
        "@modelcontextprotocol/sdk",
        "zod",
        "./agent-runtime.bundle.mjs",
    ],
});
