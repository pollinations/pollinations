#!/usr/bin/env node

import debug from "debug";
import { createGenerateTextWithHistory } from "./api";
import { runBot } from "./bot-loop";
import { pollinationsConfig } from "./config";
import type { BotConfig } from "./types";

const log = debug("app:cli");

/**
 * Parse command line arguments
 */
function parseArgs(): {
    model: string;
    name?: string;
    personality?: string;
    channels?: string[];
    globalChannels?: string[];
} {
    const args = process.argv.slice(2);

    // A model name never starts with "-", so --help and -h print usage.
    if (
        !args.length ||
        args[0].startsWith("-") ||
        (args[1] && !args[1].startsWith("--"))
    ) {
        console.error(`
Usage: npm run start-bot -- <model> [options]

Arguments:
  model       Bot model name (e.g., 'geminisearch', 'deepseek', 'chickytutor')

Environment:
  DISCORD_BOT_TOKEN          Discord bot token

Options:
  --name <name>              Bot display name (defaults to model name)
  --personality <text>       Bot personality description
  --channels <id1,id2,...>   Comma-separated conversation channel IDs
  
Examples:
  npm run start-bot -- geminisearch
  npm run start-bot -- deepseek --name "DeepSeek AI" --personality "A thoughtful AI researcher"
  npm run start-bot -- chickytutor --channels "1370368057641533440,1234567890123456789"
`);
        process.exit(1);
    }

    const model = args[0];

    let name: string | undefined;
    let personality: string | undefined;
    let channels: string[] | undefined;
    let globalChannels: string[] | undefined;

    // Parse optional arguments
    for (let i = 1; i < args.length; i++) {
        const arg = args[i];

        if (arg === "--name" && i + 1 < args.length) {
            name = args[i + 1];
            i++; // Skip next argument as it's the value
        } else if (arg === "--personality" && i + 1 < args.length) {
            personality = args[i + 1];
            i++; // Skip next argument as it's the value
        } else if (arg === "--channels" && i + 1 < args.length) {
            channels = args[i + 1]
                .split(",")
                .map((id) => id.trim())
                .filter(Boolean);
            i++;
        } else if (arg === "--global-channels" && i + 1 < args.length) {
            globalChannels = args[i + 1]
                .split(",")
                .map((id) => id.trim())
                .filter(Boolean);
            i++;
        }
    }

    return { model, name, personality, channels, globalChannels };
}

/**
 * Create bot configuration from CLI arguments
 */
function createBotConfig(
    args: ReturnType<typeof parseArgs>,
    token: string,
): BotConfig {
    // Get global conversation channels from environment as fallback
    let globalChannels: string[] | undefined;

    if (process.env.CONVERSATION_CHANNELS?.trim()) {
        globalChannels = process.env.CONVERSATION_CHANNELS.split(",")
            .map((id) => id.trim())
            .filter(Boolean);
        // If after filtering we have no valid IDs, treat as undefined
        if (globalChannels.length === 0) {
            globalChannels = undefined;
        }
    }

    return {
        name: args.name || args.model,
        token,
        model: args.model,
        personality: args.personality || "A helpful AI assistant",
        conversationChannelIds: args.channels || globalChannels,
        globalChannelIds: args.globalChannels,
    };
}

/**
 * Main CLI function
 */
async function main() {
    try {
        log("Starting Discord bot CLI...");

        // Parse command line arguments
        const args = parseArgs();

        // Validate token
        const token = process.env.DISCORD_BOT_TOKEN;
        if (!token || token.includes("YOUR_BOT_TOKEN")) {
            console.error("Error: Invalid or missing DISCORD_BOT_TOKEN");
            process.exit(1);
        }

        // Create bot configuration
        const config = createBotConfig(args, token);
        log("Created bot config:", { name: config.name, model: config.model });

        // Create text generation function
        const generateText = createGenerateTextWithHistory(
            pollinationsConfig.baseUrl,
        );

        // Set up shutdown handlers
        process.on("SIGINT", () => {
            log("Received SIGINT, shutting down gracefully...");
            process.exit(0);
        });

        process.on("SIGTERM", () => {
            log("Received SIGTERM, shutting down gracefully...");
            process.exit(0);
        });

        console.log(`🚀 Starting bot: ${config.name} (${config.model})`);
        console.log(`📝 Personality: ${config.personality}`);
        if (
            config.conversationChannelIds &&
            config.conversationChannelIds.length > 0
        ) {
            console.log(
                `💬 Conversation channels: ${config.conversationChannelIds.join(", ")}`,
            );
        } else {
            console.log(
                `💬 Conversation channels: DISABLED (bot will only respond to mentions and DMs)`,
            );
        }
        console.log(`🔧 Debug logs: Set DEBUG=app:* to see detailed logs`);
        console.log("");

        // Run the bot (never returns)
        await runBot(config, generateText);
    } catch (error) {
        console.error("Fatal error:", error);
        process.exit(1);
    }
}

// Only run main if this file is executed directly
if (require.main === module) {
    main().catch((error) => {
        console.error("Unhandled error:", error);
        process.exit(1);
    });
}

export { main as runSingleBot };
