import { existsSync } from "node:fs";
import { join } from "node:path";
import polliSkill from "../../SKILL.md?raw";
import {
    readTextIfExists,
    removeIfExists,
    resolveHomePath,
    writeTextAtomic,
} from "./fs.js";
import { resolveHarnessKey } from "./keys.js";
import { applyWithSnapshot, restoreOrStrip } from "./snapshot.js";
import type { HarnessAdapter, HarnessContext, HarnessResult } from "./types.js";

const ID = "cursor";
const LABEL = "Cursor";
const KEY_ENV = "POLLINATIONS_API_KEY";

/**
 * Cursor discovers personal Agent Skills under `~/.cursor/skills/<name>/SKILL.md`
 * (Agent Skills format). MCP already has a client adapter
 * (`polli mcp install cursor`); this harness installs the polli skill + a short
 * rule so an agent that has never heard of Pollinations can find us.
 */
export const cursorDir = (ctx: HarnessContext) => {
    const configured = ctx.env.CURSOR_HOME?.trim();
    if (configured) return resolveHomePath(ctx.home, configured);
    return join(ctx.home, ".cursor");
};

const polliSkillFile = (ctx: HarnessContext) =>
    join(cursorDir(ctx), "skills", "polli", "SKILL.md");
const ruleFile = (ctx: HarnessContext) =>
    join(cursorDir(ctx), "rules", "pollinations.mdc");
const envFile = (ctx: HarnessContext) =>
    join(cursorDir(ctx), "pollinations.env");

const CURSOR_RULE = `---
description: Generate images, audio, or text with Pollinations when the user asks for media generation
alwaysApply: false
---

# Pollinations

When the user asks to generate an image, audio, video, or call Pollinations:

1. Read \`~/.cursor/skills/polli/SKILL.md\` and follow it (install \`polli\` if needed).
2. **First keyless image** (no account): Free API Classic —
   \`https://image.pollinations.ai/prompt/<urlencoded prompt>\`
   (about 1 image / 45s / IP, wordmark). Fresh prompts on
   \`https://gen.pollinations.ai/image/...\` need a key and return **401**.
3. Authenticated REST: \`Authorization: Bearer $POLLINATIONS_API_KEY\`
   (see \`~/.cursor/pollinations.env\` from \`polli harness cursor on\`).
   Hosted REST skill: https://gen.pollinations.ai/.well-known/agent-skills/pollinations-api/SKILL.md
4. Optional MCP tools: \`polli mcp install cursor --all\`, then restart Cursor.
`;

const files = (ctx: HarnessContext) => [
    polliSkillFile(ctx),
    ruleFile(ctx),
    envFile(ctx),
];

const keyLine = new RegExp(`^\\s*(?:export\\s+)?${KEY_ENV}\\s*=`, "u");

const readKey = (ctx: HarnessContext): string | null => {
    const text = readTextIfExists(envFile(ctx));
    if (!text) return null;
    const line = text.split("\n").find((row) => keyLine.test(row));
    if (!line) return null;
    const raw = line.split("=").slice(1).join("=").trim();
    if (!raw) return null;
    if (
        (raw.startsWith('"') && raw.endsWith('"')) ||
        (raw.startsWith("'") && raw.endsWith("'"))
    ) {
        return raw.slice(1, -1);
    }
    return raw;
};

const writeEnvKey = (ctx: HarnessContext, key: string) => {
    const lines = (readTextIfExists(envFile(ctx)) ?? "")
        .split("\n")
        .filter((line) => line.length > 0 && !keyLine.test(line));
    lines.push(`${KEY_ENV}=${JSON.stringify(key)}`);
    writeTextAtomic(envFile(ctx), `${lines.join("\n")}\n`, 0o600);
};

const writeConfig = (ctx: HarnessContext, apiKey: string) => {
    writeTextAtomic(polliSkillFile(ctx), polliSkill, 0o600);
    writeTextAtomic(ruleFile(ctx), CURSOR_RULE, 0o600);
    writeEnvKey(ctx, apiKey);
};

const stripConfig = (ctx: HarnessContext): boolean => {
    let changed = false;
    for (const path of [polliSkillFile(ctx), ruleFile(ctx), envFile(ctx)]) {
        if (readTextIfExists(path) !== null) {
            removeIfExists(path);
            changed = true;
        }
    }
    return changed;
};

const result = (ctx: HarnessContext): HarnessResult => {
    const installed = existsSync(cursorDir(ctx));
    const hasPolli = readTextIfExists(polliSkillFile(ctx)) !== null;
    const hasRule = readTextIfExists(ruleFile(ctx)) !== null;
    const hasKey = Boolean(readKey(ctx));
    const configured = hasPolli && hasRule && hasKey;
    return {
        harness: ID,
        label: LABEL,
        installed,
        configured,
        files: files(ctx),
        next: !installed
            ? "Install Cursor Desktop so ~/.cursor exists, then re-run: polli harness cursor on"
            : !configured
              ? "Run: polli harness cursor on"
              : "Ready. Restart Cursor (or start a new Agent chat). Optional: polli mcp install cursor --all",
    };
};

export const configureCursor = (
    ctx: HarnessContext,
    apiKey: string,
): HarnessResult => {
    applyWithSnapshot(ctx, ID, files(ctx), () => writeConfig(ctx, apiKey));
    return result(ctx);
};

export const disableCursor = (ctx: HarnessContext): HarnessResult => {
    const outcome = restoreOrStrip(ctx, ID, files(ctx), () => stripConfig(ctx));
    return { ...result(ctx), configured: false, outcome };
};

export const cursor = {
    id: ID,
    label: LABEL,
    description:
        "Install Pollinations Agent Skills + a Cursor rule (MCP: polli mcp install cursor)",
    restartHint:
        "Restart Cursor or open a new Agent chat so it picks up ~/.cursor/skills and rules.",

    async on(ctx, options) {
        if (!existsSync(cursorDir(ctx))) {
            throw new Error(
                `Cursor config dir not found at ${cursorDir(ctx)}. Open Cursor once, or set CURSOR_HOME.`,
            );
        }
        const apiKey = await resolveHarnessKey(
            { id: ID, label: LABEL, existingKey: readKey(ctx) },
            { browser: options.browser },
        );
        return configureCursor(ctx, apiKey);
    },

    off: disableCursor,
    status: result,
} satisfies HarnessAdapter;
