import {
    chmodSync,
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
import { expectOwnerOnly } from "../testing/file-mode.js";
import {
    configureCrumb,
    crumb,
    crumbVersionSupported,
    disableCrumb,
} from "./crumb.js";
import type { HarnessContext } from "./types.js";

let home: string;
let ctx: HarnessContext;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "polli-crumb-harness-"));
    ctx = { home, env: {} };
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const keyFile = () => join(home, ".crumb", "pollinations.key");
const agentConfig = () => join(home, ".crumb", "agent.json");

describe("crumb harness", () => {
    it("writes an owner-only key file and leaves agent.json alone", () => {
        mkdirSync(join(home, ".crumb"), { recursive: true });
        writeFileSync(agentConfig(), '{"active_model_pack":"deep"}\n');

        expect(configureCrumb(ctx, "sk_test_key")).toMatchObject({
            harness: "crumb",
            configured: true,
        });
        expect(readFileSync(keyFile(), "utf-8")).toBe("sk_test_key\n");
        expectOwnerOnly(keyFile());
        expect(readFileSync(agentConfig(), "utf-8")).toBe(
            '{"active_model_pack":"deep"}\n',
        );
    });

    it("removes the key file it created on off", () => {
        configureCrumb(ctx, "sk_test_key");
        expect(disableCrumb(ctx)).toMatchObject({
            configured: false,
            outcome: "restored",
        });
        expect(existsSync(keyFile())).toBe(false);
    });

    it("restores a key file that existed before on", () => {
        mkdirSync(join(home, ".crumb"), { recursive: true });
        writeFileSync(keyFile(), "sk_own_key\n", { mode: 0o600 });
        configureCrumb(ctx, "sk_test_key");
        expect(disableCrumb(ctx).outcome).toBe("restored");
        expect(readFileSync(keyFile(), "utf-8")).toBe("sk_own_key\n");
    });

    it("leaves an unmanaged key alone on off", () => {
        mkdirSync(join(home, ".crumb"), { recursive: true });
        writeFileSync(keyFile(), "sk_own_key\n", { mode: 0o600 });

        expect(disableCrumb(ctx).outcome).toBe("unchanged");
        expect(readFileSync(keyFile(), "utf-8")).toBe("sk_own_key\n");
    });

    it("preserves a replacement key on off", () => {
        configureCrumb(ctx, "sk_test_key");
        writeFileSync(keyFile(), "sk_replacement\n");

        expect(disableCrumb(ctx).outcome).toBe("unchanged");
        expect(readFileSync(keyFile(), "utf-8")).toBe("sk_replacement\n");
    });

    it("reports unconfigured when there is no key file", () => {
        expect(crumb.status(ctx)).toMatchObject({
            harness: "crumb",
            configured: false,
        });
    });

    it("stops before configuration when Crumb is unavailable", async () => {
        await expect(crumb.on(ctx, {})).rejects.toThrow("Crumb was not found");
        expect(existsSync(keyFile())).toBe(false);
    });

    it("points --model at Crumb's own model packs", async () => {
        await expect(
            crumb.on(ctx, { model: "openai/gpt-5.4-nano" }),
        ).rejects.toThrow("/model inside Crumb");
        expect(existsSync(keyFile())).toBe(false);
    });

    it("accepts Crumb 1.8.0 and newer only", () => {
        expect(crumbVersionSupported("crumb 1.8.0")).toBe(true);
        expect(crumbVersionSupported("crumb 1.10.2")).toBe(true);
        expect(crumbVersionSupported("crumb 2.0.0")).toBe(true);
        expect(crumbVersionSupported("crumb 1.7.2")).toBe(false);
        expect(crumbVersionSupported("crumb 0.9.9")).toBe(false);
        expect(crumbVersionSupported("")).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
        "stops before key creation when Crumb is too old",
        async () => {
            const bin = join(home, "bin");
            mkdirSync(bin);
            writeFileSync(
                join(bin, "crumb"),
                "#!/bin/sh\necho 'crumb 1.7.2'\n",
            );
            chmodSync(join(bin, "crumb"), 0o755);

            await expect(
                crumb.on({ home, env: { PATH: bin } }, {}),
            ).rejects.toThrow("update to Crumb 1.8.0");
            expect(existsSync(keyFile())).toBe(false);
        },
    );
});
