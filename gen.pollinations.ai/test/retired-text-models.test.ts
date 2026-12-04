import {
    getRegistryModelDefinition,
    getVisibleTextModels,
    UPSTREAM_RETIRED_MODELS,
} from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";

/**
 * These routes stay registered so pinned clients keep working, but their
 * configured upstream no longer serves them, so discovery must not list them.
 */
describe("retired upstream routes", () => {
    it("stay out of model discovery", () => {
        const visible = new Set<string>(getVisibleTextModels());
        for (const id of UPSTREAM_RETIRED_MODELS) {
            expect(visible.has(id), `${id} should not be listed`).toBe(false);
        }
    });

    it("stay resolvable for pinned clients", () => {
        for (const id of UPSTREAM_RETIRED_MODELS) {
            const definition = getRegistryModelDefinition(
                id as Parameters<typeof getRegistryModelDefinition>[0],
            );
            expect(definition, `${id} should still resolve`).toBeDefined();
            expect(definition.hidden, `${id} should stay hidden`).toBe(true);
        }
    });
});
