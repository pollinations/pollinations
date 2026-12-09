import { pathToFileURL } from "node:url";

// Loader hooks for the bot-cap wiring tests: replaces discord.js, axios,
// dotenv/config and the interactions server with local stubs so the real bot
// module (bot.ts) can be imported and driven without Discord or a live key.
// Everything else resolves normally (including the bots' own source and the
// shared rate-limit module, which are the code under test).

const stubUrl = (name) =>
    pathToFileURL(new URL(`./stubs/${name}`, import.meta.url).pathname).href;

const STUBS = {
    "discord.js": stubUrl("discord.js.stub.mjs"),
    axios: stubUrl("axios.stub.mjs"),
    "dotenv/config": stubUrl("dotenv-config.stub.mjs"),
};

export async function resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) {
        return { url: STUBS[specifier], shortCircuit: true };
    }
    if (specifier.endsWith("family/azure/interactions.ts")) {
        return {
            url: stubUrl("interactions.stub.mjs"),
            shortCircuit: true,
        };
    }
    return nextResolve(specifier, context);
}
