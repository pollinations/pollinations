import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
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

it.skipIf(process.platform === "win32")(
    "tightens credentials.json permissions on re-login",
    async () => {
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
            writeFileSync(file, '{"apiKey":"sk_old"}');
            chmodSync(file, 0o644);
            saveCredentials({ apiKey: "sk_new" });
            expect(statSync(file).mode & 0o777).toBe(0o600);
        } finally {
            rmSync(home, { recursive: true, force: true });
            vi.resetModules();
        }
    },
);

it("reports custom hosts without echoing URL credentials or failing on a bad override", async () => {
    vi.stubEnv("POLLINATIONS_ENV", "");
    vi.stubEnv(
        "POLLINATIONS_BASE_URL",
        "https://example:fixture@localhost:8788",
    );
    vi.stubEnv("POLLINATIONS_ENTER_URL", "bad URL");
    vi.resetModules();
    try {
        const { authTarget } = await import("./config.js");
        expect(authTarget).toEqual({
            environment: "custom",
            host: "localhost:8788",
            login_host: "invalid",
        });
    } finally {
        vi.resetModules();
    }
});

it("keeps isolated staging on .dev with its own login", async () => {
    const home = mkdtempSync(join(tmpdir(), "polli-isolated-"));
    try {
        vi.stubEnv("HOME", home);
        vi.stubEnv("USERPROFILE", home);
        vi.stubEnv("POLLINATIONS_ENV", "isolated-staging");
        vi.stubEnv("POLLINATIONS_API_KEY", "inherited");
        for (const service of ["BASE", "ENTER", "MEDIA"]) {
            vi.stubEnv(
                `POLLINATIONS_${service}_URL`,
                "https://override.invalid",
            );
        }
        const dir = join(home, ".pollinations");
        mkdirSync(dir);
        for (const file of ["credentials.json", "credentials.staging.json"]) {
            writeFileSync(join(dir, file), '{"apiKey":"other"}');
        }
        vi.resetModules();
        const config = await import("./config.js");
        expect(config.BASE_URL).toBe("https://gen.pollinations.dev");
        expect(config.ENTER_URL).toBe("https://enter.pollinations.dev");
        expect(config.MEDIA_URL).toBe("https://media.pollinations.dev");
        expect(config.authTarget).toEqual({
            environment: "isolated-staging",
            host: "gen.pollinations.dev",
            login_host: "enter.pollinations.dev",
        });
        expect(config.LOGIN_CLIENT_ID).toBeUndefined();
        expect(config.resolveApiKey()).toBeUndefined();
        config.saveCredentials({ apiKey: "isolated" });
        expect(config.resolveApiKey()).toBe("isolated");
        expect(config.resolveApiKey("explicit")).toBe("explicit");
    } finally {
        rmSync(home, { recursive: true, force: true });
        vi.resetModules();
    }
});

it("drops one trailing slash from URL overrides", async () => {
    vi.stubEnv("POLLINATIONS_ENV", "");
    vi.stubEnv("POLLINATIONS_BASE_URL", "https://example.test/");
    vi.stubEnv("POLLINATIONS_ENTER_URL", "https://enter.example.test/");
    vi.stubEnv("POLLINATIONS_MEDIA_URL", "https://media.example.test/");
    vi.resetModules();
    try {
        const config = await import("./config.js");
        expect(config.BASE_URL).toBe("https://example.test");
        expect(config.ENTER_URL).toBe("https://enter.example.test");
        expect(config.MEDIA_URL).toBe("https://media.example.test");
    } finally {
        vi.resetModules();
    }
});
