import assert from "node:assert/strict";
import {
    chmodSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// saveCredentials must enforce owner-only mode on EVERY write, not only at
// file creation: a pre-existing ~/.pollinations/credentials.json (e.g. after
// a mode-flattening home copy/restore with scp -r / rsync without -p / a
// FAT archive) would otherwise keep its loose mode while receiving the
// fresh sk_ account key, leaving the secret readable by co-resident users.

const home = join(tmpdir(), `polli-credentials-mode-${process.pid}`);
mkdirSync(join(home, ".pollinations"), { recursive: true, mode: 0o700 });
process.env.HOME = home; // os.homedir() honors $HOME on POSIX
process.env.POLLINATIONS_ENV = "";

const { saveCredentials, clearCredentials } = await import(
    "../src/lib/config.ts"
);

const credFile = join(home, ".pollinations", "credentials.json");
const posix = process.platform !== "win32";

test("re-login enforces owner-only mode on a pre-existing loose credentials.json", {
    skip: !posix,
}, () => {
    writeFileSync(credFile, "{}"); // pre-existing file...
    chmodSync(credFile, 0o644); // ...with a mode-flattened 0644
    saveCredentials({ apiKey: "sk_TEST_SECRET" });
    assert.equal(
        statSync(credFile).mode & 0o777,
        0o600,
        "credentials.json must be owner-only after re-login",
    );
});

test("fresh login still writes an owner-only credentials.json", {
    skip: !posix,
}, () => {
    clearCredentials();
    saveCredentials({ apiKey: "sk_TEST_SECRET_2" });
    assert.equal(
        statSync(credFile).mode & 0o777,
        0o600,
        "credentials.json must be owner-only after a fresh login",
    );
});

test("the account key is actually persisted for the next command", () => {
    saveCredentials({ apiKey: "sk_TEST_SECRET_3" });
    const content = JSON.parse(readFileSync(credFile, "utf-8"));
    assert.equal(content.apiKey, "sk_TEST_SECRET_3");
});
