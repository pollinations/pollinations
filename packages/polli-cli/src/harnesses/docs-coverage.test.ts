import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HARNESSES } from "./index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const skill = () => readFileSync(join(root, "SKILL.md"), "utf8");
const readme = () => readFileSync(join(root, "README.md"), "utf8");

describe("harness docs coverage", () => {
    it("lists every shipped harness id in SKILL.md and README.md", () => {
        const skillText = skill();
        const readmeText = readme();
        for (const { id } of HARNESSES) {
            expect(skillText, `SKILL.md missing harness ${id}`).toContain(
                `polli harness ${id}`,
            );
            expect(readmeText, `README.md missing harness ${id}`).toContain(
                `polli harness ${id}`,
            );
        }
    });
});
