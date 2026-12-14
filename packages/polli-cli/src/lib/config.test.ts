import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveApiKey } from "./config.js";

afterEach(() => {
    vi.unstubAllEnvs();
});

it("uses POLLINATIONS_API_KEY unless --key is given", () => {
    vi.stubEnv("POLLINATIONS_API_KEY", "sk_env");
    expect(resolveApiKey()).toBe("sk_env");
    expect(resolveApiKey("sk_flag")).toBe("sk_flag");
});

it("ignores invalid credential file shapes without throwing", async () => {
    const home = mkdtempSync(join(tmpdir(), "polli-config-"));
    try {
        vi.stubEnv("HOME", home);
        vi.stubEnv("USERPROFILE", home);
        vi.stubEnv("POLLINATIONS_ENV", "");
        vi.stubEnv("POLLINATIONS_API_KEY", "");
        vi.resetModules();
        const { loadCredentials, resolveApiKey } = await import("./config.js");
        const dir = join(home, ".pollinations");
        mkdirSync(dir);
        const file = join(dir, "credentials.json");
        expect(resolveApiKey()).toBeUndefined();
        for (const content of [
            "null",
            "[]",
            '"not an object"',
            "42",
            "{}",
            '{"apiKey":null}',
            '{"apiKey":123}',
            '{"apiKey":{}}',
            "{",
        ]) {
            writeFileSync(file, content);
            expect(loadCredentials()).toEqual({});
            expect(resolveApiKey()).toBeUndefined();
        }
        writeFileSync(file, '{"apiKey":"sk_fixture"}');
        expect(resolveApiKey()).toBe("sk_fixture");
        expect(resolveApiKey("sk_flag")).toBe("sk_flag");
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_env");
        expect(resolveApiKey()).toBe("sk_env");
    } finally {
        rmSync(home, { recursive: true, force: true });
        vi.resetModules();
    }
});

it("tightens credentials.json permissions on re-login", async () => {
    const home = mkdtempSync(join(tmpdir(), "polli-config-mode-"));
    try {
        vi.stubEnv("HOME", home);
        vi.stubEnv("USERPROFILE", home);
        vi.stubEnv("POLLINATIONS_ENV", "");
        vi.stubEnv("POLLINATIONS_API_KEY", "");
        vi.resetModules();
        const { saveCredentials } = await import("./config.js");
        const dir = join(home, ".pollinations");
        mkdirSync(dir);
        const file = join(dir, "credentials.json");
        writeFileSync(file, '{"apiKey":"sk_old"}', { mode: 0o644 });
        chmodSync(file, 0o644);
        expect(statSync(file).mode & 0o777).toBe(0o644);
        saveCredentials({ apiKey: "sk_new" });
        expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
        rmSync(home, { recursive: true, force: true });
        vi.resetModules();
    }
});
