// @vitest-environment node
import { expect, it } from "vitest";
import { IMAGE_SERVICES } from "@shared/registry/image/index.ts";
import { IMAGE_SERVICES as LEGACY } from "../../shared/registry/legacy-tmp/image.ts";

const normalize = (value: unknown) =>
    JSON.stringify(value, (_key, v) =>
        v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
              )
            : v,
    );

it("matches the upstream image table", () => {
    expect(Object.keys(IMAGE_SERVICES).sort()).toEqual(
        Object.keys(LEGACY).sort(),
    );
    const diffs = Object.keys(LEGACY).filter(
        (key) =>
            normalize((IMAGE_SERVICES as Record<string, unknown>)[key]) !==
            normalize((LEGACY as Record<string, unknown>)[key]),
    );
    expect(diffs).toEqual([]);
});
