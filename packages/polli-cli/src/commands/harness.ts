import { homedir } from "node:os";
import { Command } from "commander";
import { HARNESSES } from "../harnesses/index.js";
import { harnessKeyIds, revokeHarnessKeys } from "../harnesses/keys.js";
import type {
    HarnessAdapter,
    HarnessContext,
    HarnessOnOptions,
} from "../harnesses/types.js";
import { gen } from "../lib/api.js";
import { fail, printInfo, printResult, printSuccess } from "../lib/output.js";
import { addKeyLimitOptions } from "./keys.js";

const context = (): HarnessContext => ({ home: homedir(), env: process.env });

const OFF_MESSAGES = {
    restored: "original config restored.",
    stripped: "Pollinations entries removed.",
    unchanged: "was not connected; nothing changed.",
};

const runOn = async (harness: HarnessAdapter, options: HarnessOnOptions) => {
    const ctx = context();
    const previous = harnessKeyIds(ctx, harness.id);
    const minted = () =>
        harnessKeyIds(ctx, harness.id).filter((id) => !previous.includes(id));
    try {
        const result = await harness.on(ctx, options).catch(async (error) => {
            // Setup failed, so the config keeps its old key: drop the new one.
            await revokeHarnessKeys(ctx, harness.id, minted());
            throw error;
        });
        // Setup works with a new key: the keys polli minted before are unused.
        if (minted().length > 0) {
            await revokeHarnessKeys(ctx, harness.id, previous);
        }
        await gen("/account/polli/harness-on", {
            method: "POST",
            body: { harness: harness.id },
        }).catch(() => undefined);
        const model = result.model ? ` (model: ${result.model})` : "";
        printSuccess(`${harness.label} now uses Pollinations${model}.`);
        printInfo(harness.restartHint);
        printResult(result);
    } catch (error) {
        fail(`Failed to connect ${harness.label}`, error);
    }
};

const runOff = async (harness: HarnessAdapter) => {
    try {
        // Before off, so a config error can't leave the key live.
        if ((await revokeHarnessKeys(context(), harness.id)) > 0) {
            printInfo(`Revoked ${harness.label}'s Pollinations key.`);
        }
        const result = await harness.off(context());
        const outcome = result.outcome ?? "unchanged";
        printSuccess(`${harness.label}: ${OFF_MESSAGES[outcome]}`);
        if (outcome !== "unchanged") printInfo(harness.restartHint);
        printResult(result);
    } catch (error) {
        fail(`Failed to disconnect ${harness.label}`, error);
    }
};

const runStatus = async (harness: HarnessAdapter) => {
    try {
        printResult(await harness.status(context()));
    } catch (error) {
        fail(`Failed to inspect ${harness.label}`, error);
    }
};

const withOnOptions = (command: Command) =>
    addKeyLimitOptions(
        command
            .option("--model <id>", "Default model for the harness")
            .option("--no-mcp", "Skip MCP tool configuration")
            .option(
                "--no-browser",
                "Print the login URL instead of opening a browser",
            )
            .optionsGroup("Key options (for the key polli creates):"),
    );

const harnessSubcommand = (harness: HarnessAdapter) => {
    const command = withOnOptions(
        new Command(harness.id).description(harness.description),
    ).action((options: HarnessOnOptions) => runOn(harness, options));

    command.addCommand(
        new Command("on")
            .description(`Connect ${harness.label} to Pollinations`)
            .action(() => runOn(harness, command.opts<HarnessOnOptions>())),
    );
    command.addCommand(
        new Command("off")
            .description(`Restore ${harness.label}'s previous configuration`)
            .action(() => runOff(harness)),
    );
    command.addCommand(
        new Command("status")
            .description(`Show ${harness.label}'s Pollinations status`)
            .action(() => runStatus(harness)),
    );
    return command;
};

export const harnessCommand = new Command("harness")
    .description("Configure coding harnesses to use Pollinations")
    .addHelpText(
        "after",
        "\nGuide: https://gen.pollinations.ai/docs#tag/coding-harnesses\n",
    );

for (const harness of HARNESSES) {
    harnessCommand.addCommand(harnessSubcommand(harness));
}
