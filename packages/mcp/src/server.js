import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { accountTools } from "./services/accountService.js";
import { audioTools } from "./services/audioService.js";
import { discoveryTools } from "./services/discoveryService.js";
import { embeddingTools } from "./services/embeddingService.js";
import { imageTools } from "./services/imageService.js";
import { jobTools } from "./services/jobService.js";
import { model3dTools } from "./services/model3dService.js";
import { createSkillSource } from "./services/skillsService.js";
import { textTools } from "./services/textService.js";
import { validateApiBaseUrl } from "./utils/coreUtils.js";

const SERVER_VERSION = "2.5.1";

const tools = [
    ...imageTools,
    ...textTools,
    ...audioTools,
    ...embeddingTools,
    ...model3dTools,
    ...jobTools,
    ...discoveryTools,
    ...accountTools,
];

export { createMcpHandler, McpServer, readRequestBody, z };

const SERVER_INSTRUCTIONS = `# Pollinations MCP Server v${SERVER_VERSION}

## Authentication
Send a Pollinations API key with every MCP request:

\`Authorization: Bearer YOUR_KEY\`

The credential is forwarded to the Pollinations API for that request only.

Get your API key at: https://enter.pollinations.ai/keys

## Model discovery and generation

Pollinations is a live multi-model gateway. Never decide that a requested model is unavailable based on prior knowledge.

- When the user names a model or provider, or asks about availability, capabilities, aliases, voices, or pricing, call listModels with the relevant modality first, narrowing with query, capabilities, agent or limit instead of listing every model.
- Match the request against both model names and aliases, then pass the canonical model name to the generation tool.
- generateText can invoke any listed text model or agent. Use listModels with agent=true to discover agents. generateImage can invoke any listed image model.
- For long video, 3D, music or audio generations, pass async=true to the generation tool to get a job id immediately instead of holding the request open, then poll getGenerationJob until it returns status succeeded (the finished media comes back as a resource link).
- transcribeAudio converts spoken audio from a public HTTPS URL into text.
- isolateSpeech removes background noise and music from a spoken audio or video URL; changeVoice transforms the speaker's identity while keeping the words and timing.
- separateStems splits a song into vocal and instrument stems and returns them as a ZIP.
- listMcpServers lists the other MCP servers Pollinations hosts, with their endpoints and pricing.
- For pricing, quote the returned pricing fields and currency; do not estimate.
- Use getModelStatus for recent health and latency, not model discovery.
- The published Agent Skills are served as MCP resources (SEP-2640): a host that supports the io.modelcontextprotocol/skills extension can list them with skills/list and read skill://<name>/SKILL.md with resources/read, then load that skill instead of improvising API calls.

## Account

- getProfile returns the linked GitHub username and community model access; name and email need the \`account:profile\` permission.
- getUsage (request history, or daily=true for a daily summary), getEarnings, listQuests and an account-wide getBalance need the \`account:usage\` permission. A key with its own budget can read that budget from getBalance without it.
- listKeys, createKey, and revokeKey manage API keys and need the \`account:keys\` permission. createKey returns the full key once; pass it to the user and do not store it.
- deploySite publishes static files at https://<name>.pollinations.app; listSites and deleteSite manage them. They need the \`account:machines\` permission.

## API Endpoint
All requests go through: ${validateApiBaseUrl()}`;

export function buildServer() {
    const server = new McpServer(
        {
            name: "pollinations-mcp",
            version: SERVER_VERSION,
        },
        {
            instructions: SERVER_INSTRUCTIONS,
            capabilities: {
                tools: {},
                resources: {},
            },
        },
    );

    for (const tool of tools) {
        const [name, description, inputSchema, handler] = tool;
        server.registerTool(
            name,
            { description, inputSchema: z.object(inputSchema) },
            handler,
        );
    }

    // The Skills extension has to be attached before the server connects.
    new SkillsExtension({
        source: createSkillSource(),
        cacheHint: { ttlMs: 300_000, cacheScope: "public" },
    }).attach(server);

    server.onerror = (error) => {
        console.error(`Server error: ${error.message}`);
    };

    return server;
}
