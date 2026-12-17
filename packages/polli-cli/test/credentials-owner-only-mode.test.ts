import {
    chmodSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const home = join(tmpdir(), `polli-credentials-mode-${process.pid}`);
mkdirSync(join(home, ".pollinations"), { recursive: true, mode: 0o700 });
process.env.HOME = home;
process.env.POLLINATIONS_ENV = "";

const { saveCredentials, clearCredentials } = await import(
    "../src/lib/config.ts"
);

const credFile = join(home, ".pollinations", "credentials.json");
const posix = process.platform !== "win32";

describe("saveCredentials owner-only file permissions", () => {
    it.skipIf(!posix)(
        "enforces owner-only mode on a pre-existing loose credentials.json",
        () => {
            writeFileSync(credFile, "{}");
            chmodSync(credFile, 0o644);
            saveCredentials({ apiKey: "test_api_key_1" });
            expect(statSync(credFile).mode & 0o777).toBe(0o600);
        },
    );

    it.skipIf(!posix)(
        "writes an owner-only credentials.json on fresh login",
        () => {
            clearCredentials();
            saveCredentials({ apiKey: "test_api_key_2" });
            expect(statSync(credFile).mode & 0o777).toBe(0o600);
        },
    );

    it("persists the account key for subsequent commands", () => {
        saveCredentials({ apiKey: "test_api_key_3" });
        const content = JSON.parse(readFileSync(credFile, "utf-8"));
        expect(content.apiKey).toBe("test_api_key_3");
    });
});
