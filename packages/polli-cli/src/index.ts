import { readFileSync } from "node:fs";
import chalk from "chalk";
import { Command } from "commander";

import { acpCommand } from "./commands/acp.js";
import { agentsCommand } from "./commands/agents.js";
import { authCommand, whoamiCommand } from "./commands/auth.js";
import { completionCommand } from "./commands/completion.js";
import { docsCommand } from "./commands/docs.js";
import { earningsCommand } from "./commands/earnings.js";
import { createGenCommand } from "./commands/gen/index.js";
import { harnessCommand } from "./commands/harness.js";
import { keysCommand } from "./commands/keys.js";
import { mcpCommand } from "./commands/mcp.js";
import { mediaCommand } from "./commands/media.js";
import { modelsCommand } from "./commands/models.js";
import { myModelsCommand } from "./commands/my-models.js";
import { questsCommand } from "./commands/quests.js";
import { sandboxCommand } from "./commands/sandbox/index.js";
import { sitesCommand } from "./commands/sites.js";
import { updateCommand } from "./commands/update.js";
import { uploadCommand } from "./commands/upload.js";
import { usageCommand } from "./commands/usage.js";

import { setKeyOverride } from "./lib/config.js";
import { configureHelp, ExitSignal, setOutputMode } from "./lib/output.js";
import { flavor } from "./lib/quotes.js";
import { notifyUpdate } from "./lib/update-notice.js";

const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
) as { name: string; version: string };

const program = new Command();

program
    .name("polli")
    .description(
        "The Pollinations CLI — for humans, AI agents, and everything in between",
    )
    .version(`${pkg.version} — ${flavor.version}`)
    .option("--json", "Output as JSON")
    .option("--key <key>", "Override stored API key for this command")
    .addHelpText(
        "after",
        chalk.dim(
            `\nAI agent? Read the skill file for the full usage map:\n  https://raw.githubusercontent.com/pollinations/pollinations/main/packages/polli-cli/SKILL.md\n`,
        ),
    )
    .hook("preAction", () => {
        const opts = program.opts();

        if (opts.json) {
            setOutputMode("json");
            process.env.NO_COLOR = "1";
        }

        if (opts.key) {
            setKeyOverride(opts.key);
        }
    })
    .hook("postAction", (_command, action) => {
        if (action.name() !== "update") return notifyUpdate(pkg);
    });

// Auth & account
program.addCommand(authCommand);
program.addCommand(whoamiCommand);
program.addCommand(keysCommand);
program.addCommand(usageCommand);
program.addCommand(earningsCommand);
program.addCommand(questsCommand);
program.addCommand(agentsCommand);
program.addCommand(myModelsCommand);
program.addCommand(mediaCommand);

// Coding harness integrations
program.addCommand(harnessCommand);

// Editors (Agent Client Protocol)
program.addCommand(acpCommand);

// E2B sandboxes
program.addCommand(sandboxCommand);

// Static sites
program.addCommand(sitesCommand);

// Generation
program.addCommand(createGenCommand());
program.addCommand(uploadCommand);

// Discovery
program.addCommand(modelsCommand);
program.addCommand(mcpCommand);
program.addCommand(docsCommand);

// Shell integration
program.addCommand(completionCommand);

// Self-update
program.addCommand(updateCommand);

configureHelp(program);

// Show help when run with no args
if (process.argv.length <= 2) {
    program.help();
}

// A closed pipe (`polli models | head`) is a successful query with nowhere
// to write, not a failure: ignore EPIPE and let the event loop drain with
// exit code 0 (no process.exit, see ExitSignal). Other stream errors throw.
for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPIPE") throw err;
    });
}

program.parseAsync(process.argv).catch((err) => {
    if (err instanceof ExitSignal) {
        // Set the code and let the event loop drain: an immediate
        // process.exit() here aborts libuv on Windows after network I/O
        // (nodejs/node#56645) and loses the intended exit code.
        process.exitCode = err.code;
        return;
    }
    process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
    process.exitCode = 1;
});
