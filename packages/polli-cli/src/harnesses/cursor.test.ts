import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    configureCursor,
    cursor,
    cursorDir,
    disableCursor,
} from "./cursor.js";
import type { HarnessContext } from "./types.js";

let home: string;
let ctx: HarnessContext;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "polli-cursor-harness-"));
    mkdirSync(join(home, ".cursor"), { recursive: true });
    ctx = { home, env: {} };
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const polliSkill = () =>
    join(home, ".cursor", "skills", "polli", "SKILL.md");
const rule = () => join(home, ".cursor", "rules", "pollinations.mdc");
const envFile = () => join(home, ".cursor", "pollinations.env");
const read = (path: string) => readFileSync(path, "utf-8");

describe("cursor harness", () => {
    it("resolves ~/.cursor by default and CURSOR_HOME when set", () => {
        expect(cursorDir(ctx)).toBe(join(home, ".cursor"));
        expect(cursorDir({ home, env: { CURSOR_HOME: "~/alt-cursor" } })).toBe(
            join(home, "alt-cursor"),
        );
    });

    it("writes polli skill, rule, and env key", () => {
        const result = configureCursor(ctx, "sk_test_cursor");
        expect(result).toMatchObject({
            harness: "cursor",
            installed: true,
            configured: true,
        });
        expect(read(polliSkill())).toContain("name: polli");
        expect(read(rule())).toContain("image.pollinations.ai/prompt/");
        expect(read(rule())).toContain("401");
        expect(read(envFile())).toContain(
            'POLLINATIONS_API_KEY="sk_test_cursor"',
        );
        expect(cursor.status(ctx)).toMatchObject({ configured: true });
    });

    it("off strips managed files", () => {
        configureCursor(ctx, "sk_test_cursor");
        const result = disableCursor(ctx);
        expect(result.configured).toBe(false);
        expect(existsSync(polliSkill())).toBe(false);
        expect(existsSync(rule())).toBe(false);
        expect(existsSync(envFile())).toBe(false);
    });

    it("status reports not installed when ~/.cursor is missing", () => {
        rmSync(join(home, ".cursor"), { recursive: true, force: true });
        expect(cursor.status(ctx)).toMatchObject({
            installed: false,
            configured: false,
        });
    });

    it("on refuses when Cursor has never created ~/.cursor", async () => {
        rmSync(join(home, ".cursor"), { recursive: true, force: true });
        await expect(cursor.on(ctx, {})).rejects.toThrow(/CURSOR_HOME/i);
    });

    it("keeps an unrelated skill while replacing polli", () => {
        const other = join(home, ".cursor", "skills", "other", "SKILL.md");
        mkdirSync(join(home, ".cursor", "skills", "other"), {
            recursive: true,
        });
        writeFileSync(other, "---\nname: other\n---\n");
        configureCursor(ctx, "sk_test_cursor");
        expect(read(other)).toContain("name: other");
        expect(read(polliSkill())).toContain("name: polli");
    });
});
