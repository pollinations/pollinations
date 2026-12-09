import { EventEmitter } from "node:events";

// discord.js stub for the bot-cap wiring tests: a Client that never connects,
// records every instance so the test can emit events at it, plus the symbols
// the bots import.

export const Events = {
    ClientReady: "clientReady",
    MessageCreate: "messageCreate",
};

export const GatewayIntentBits = {
    Guilds: 1,
    GuildMessages: 2,
    MessageContent: 4,
    Partials: 8,
};

export const Partials = {
    Message: "message",
    Channel: "channel",
    Reaction: "reaction",
};

export class AttachmentBuilder {
    constructor(buffer, options) {
        this.buffer = buffer;
        this.name = options?.name;
    }
}

export class Client extends EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.user = {
            id: "bot-1",
            setPresence() {},
        };
        this.channels = {
            fetch: async () => null,
        };
        globalThis.__stubClients.push(this);
    }

    async login() {
        return "stub-session";
    }
}

globalThis.__stubClients = globalThis.__stubClients ?? [];
