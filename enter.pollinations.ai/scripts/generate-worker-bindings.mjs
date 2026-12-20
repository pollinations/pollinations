import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { experimental_readRawConfig } from "wrangler";

// Staging only supplies Vite build inputs. Its runtime bindings are assembled
// at deploy time. Including the partial config makes DB and KV optional everywhere.
const { rawConfig } = experimental_readRawConfig({ config: "wrangler.toml" });
delete rawConfig.env.staging;
const config = ".wrangler-types.json";
const output = "worker-bindings.d.ts";
writeFileSync(config, JSON.stringify(rawConfig), { flag: "wx" });
try {
    execFileSync(
        "wrangler",
        [
            "types",
            "--config",
            config,
            "--env-file",
            process.argv[2],
            "--include-runtime=false",
            "--env-interface",
            "CloudflareBindings",
            output,
        ],
        { stdio: "inherit" },
    );
    // Keep the temporary SOPS path out of the generated command comment.
    writeFileSync(
        output,
        readFileSync(output, "utf8").replace(process.argv[2], "<dev-vars>"),
    );
} finally {
    unlinkSync(config);
}
