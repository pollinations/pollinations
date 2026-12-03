import { createMiddleware } from "hono/factory";
import { assertGenerationRunning } from "../generation-pause.ts";

/** Reject at ingress before authentication, model lookups or request parsing. */
export const generationRunning = createMiddleware<{
    Bindings: Parameters<typeof assertGenerationRunning>[0];
}>(async (c, next) => {
    await assertGenerationRunning(c.env);
    await next();
});
