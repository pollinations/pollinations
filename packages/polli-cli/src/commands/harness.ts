import { homedir } from "node:os";
import { Command } from "commander";
import { HARNESSES } from "../harnesses/index.js";
import {
    DEFAULT_SESSION_TTL_SECONDS,
    mintHarnessSessionKey,
    readHarnessSession,
    revokeHarnessSession,
} from "../harnesses/session.js";
import type {
    HarnessAdapter,
    HarnessContext,
    HarnessOnOptions,
} from "../harnesses/types.js";
import { gen } from "../lib/api.js";
import { fail, printInfo, printResult, printSuccess } from "../lib/output.js";
import { MODELS_HELP } from "./keys.js";

const context = (): HarnessContext => ({ home: homedir(), env: process.env });

/**
 * Validate the session flags and turn commander's strings into the values the
 * key creation endpoint expects.
 */
const sessionOptions = (options: HarnessOnOptions): HarnessOnOptions => {
    const configured =
        options.sessionTtl !== undefined ||
        options.sessionBudget !== undefined ||
        options.sessionModels !== undefined;
    if (!options.session) {
        if (configured) {
            fail(
                "--session-ttl, --session-budget and --session-models require --session",
            );
        }
        return options;
    }

    const ttl = Number(options.sessionTtl ?? DEFAULT_SESSION_TTL_SECONDS);
    if (!Number.isInteger(ttl) || ttl < 60) {
        fail("--session-ttl must be a whole number of seconds, at least 60");
    }
    let budget: number | undefined;
    if (options.sessionBudget !== undefined) {
        budget = Number(options.sessionBudget);
        if (!Number.isFinite(budget) || budget <= 0) {
            fail("--session-budget must be a positive number of dollars");
        }
    }
    return { ...options, sessionTtl: ttl, sessionBudget: budget };
};

const OFF_MESSAGES = {
    restored: "original config restored.",
    stripped: "Pollinations entries removed.",
    unchanged: "was not connected; nothing changed.",
};

const runOn = async (harness: HarnessAdapter, rawOptions: HarnessOnOptions) => {
    try {
        const options = sessionOptions(rawOptions);
        if (options.session) {
            options.sessionKey = await mintHarnessSessionKey(
                context(),
                harness,
                options,
            );
        }
        let result: Awaited<ReturnType<HarnessAdapter["on"]>>;
        try {
            result = await harness.on(context(), options);
        } catch (error) {
            // The harness never started, so the session key has no owner.
            if (options.session) {
                await revokeHarnessSession(context(), harness.id);
            }
            throw error;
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
        const result = await harness.off(context());
        const revoked = await revokeHarnessSession(context(), harness.id);
        if (revoked) {
            printInfo(`Revoked ${harness.label}'s session key.`);
        }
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
        const session = readHarnessSession(context(), harness.id);
        if (session) {
            const budget =
                session.budget == null ? "no budget" : `$${session.budget}`;
            printInfo(`Session key expires ${session.expiresAt} (${budget}).`);
        }
    } catch (error) {
        fail(`Failed to inspect ${harness.label}`, error);
    }
};

const withOnOptions = (command: Command) =>
    command
        .option("--model <id>", "Default model for the harness")
        .option("--no-mcp", "Skip MCP tool configuration")
        .option(
            "--no-browser",
            "Print the login URL instead of opening a browser",
        )
        .option(
            "--session",
            "Mint a key that expires when the session does, instead of a permanent harness key",
        )
        .option(
            "--session-ttl <seconds>",
            `Session key lifetime in seconds (default ${DEFAULT_SESSION_TTL_SECONDS}, 12 hours)`,
        )
        .option(
            "--session-budget <dollars>",
            "Spending cap for the session key",
        )
        .option("--session-models <models...>", MODELS_HELP);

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
