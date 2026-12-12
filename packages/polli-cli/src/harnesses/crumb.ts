import { join } from "node:path";
import {
    commandExists,
    readTextIfExists,
    removeIfExists,
    writeTextAtomic,
} from "./fs.js";
import { resolveHarnessKey } from "./keys.js";
import { applyWithSnapshot, restoreOrStrip } from "./snapshot.js";
import type { HarnessAdapter, HarnessContext, HarnessResult } from "./types.js";

const ID = "crumb";
const LABEL = "Crumb";

// Crumb reads this owner-only file when POLLINATIONS_API_KEY is unset, so the
// adapter never edits Crumb's agent.json and its built-in model packs stay.
const keyPath = (ctx: HarnessContext) =>
    join(ctx.home, ".crumb", "pollinations.key");
const files = (ctx: HarnessContext) => [keyPath(ctx)];
const storedKey = (ctx: HarnessContext) =>
    readTextIfExists(keyPath(ctx))?.trim() || null;

const result = (ctx: HarnessContext): HarnessResult => ({
    harness: ID,
    label: LABEL,
    installed: commandExists("crumb", ctx.env),
    configured: storedKey(ctx) !== null,
    files: files(ctx),
});

export const configureCrumb = (ctx: HarnessContext, apiKey: string) => {
    applyWithSnapshot(ctx, ID, files(ctx), () =>
        writeTextAtomic(keyPath(ctx), `${apiKey}\n`, 0o600),
    );
    return result(ctx);
};

export const disableCrumb = (ctx: HarnessContext): HarnessResult => {
    const outcome = restoreOrStrip(ctx, ID, files(ctx), () => {
        if (readTextIfExists(keyPath(ctx)) === null) return false;
        removeIfExists(keyPath(ctx));
        return true;
    });
    return { ...result(ctx), configured: false, outcome };
};

export const crumb: HarnessAdapter = {
    id: ID,
    label: LABEL,
    description:
        "Give Crumb a Pollinations key for its default models and connectors",
    restartHint: "Changes apply on Crumb's next request.",

    async on(ctx, options) {
        if (options.model) {
            throw new Error(
                "Crumb picks models from its packs; choose one with /model inside Crumb instead of --model.",
            );
        }
        if (!commandExists("crumb", ctx.env)) {
            throw new Error(
                "Crumb was not found. Install it first: https://crumb.elixpo.com/docs/installation",
            );
        }
        const apiKey = await resolveHarnessKey(
            ctx,
            { id: ID, label: LABEL, existingKey: storedKey(ctx) },
            options,
        );
        return configureCrumb(ctx, apiKey);
    },

    off: disableCrumb,
    status: result,
};
