import { getVisibleTextModels } from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";

/**
 * These routes stay registered so pinned clients keep working, but their
 * configured upstream no longer serves them, so discovery must not list them.
 */
const RETIRED_ROUTES = [
    "liquid/d1",
    "inclusionai/ling-3.2-flash",
    "meituan/longcat-2.0",
    "poolside/laguna-s-2.1",
    "qwen/qwen3-vl-235b-a22b-thinking",
    "stepfun/step-3.5-flash",
    "thinkingmachines/inkling",
    "xiaomi/mimo-v2.5",
] as const;

describe("retired upstream routes", () => {
    it("stay out of model discovery", () => {
        const visible = new Set<string>(getVisibleTextModels());
        for (const id of RETIRED_ROUTES) {
            expect(visible.has(id), `${id} should not be listed`).toBe(false);
        }
    });
});
