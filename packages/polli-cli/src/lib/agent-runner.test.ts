import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAgentFile } from "./agent-runner.js";

const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ auth: req.headers.authorization }));
});
const otherServer = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ auth: req.headers.authorization ?? "none" }));
});
let baseUrl = "";
let otherUrl = "";
const dir = mkdtempSync(join(tmpdir(), "polli-agent-run-"));
const agentFile = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, body);
    return file;
};

beforeAll(async () => {
    await Promise.all([
        new Promise<void>((done) => server.listen(0, done)),
        new Promise<void>((done) => otherServer.listen(0, done)),
    ]);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    otherUrl = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
});
afterAll(() => {
    server.close();
    otherServer.close();
});

describe("runAgentFile", () => {
    it("lets pollinations() reach the API with the caller's key", async () => {
        const file = agentFile(
            "ok.ts",
            `export default async ({ pollinations }: any) => pollinations("/ping");`,
        );
        const response = await runAgentFile(file, "hi", baseUrl, "sk_test");
        expect(await response.json()).toEqual({ auth: "Bearer sk_test" });
    });

    it("does not send the caller's key to other origins", async () => {
        const file = agentFile(
            "other.ts",
            `export default async () => fetch(${JSON.stringify(otherUrl)});`,
        );
        const response = await runAgentFile(file, "hi", baseUrl, "sk_test");
        expect(await response.json()).toEqual({ auth: "none" });
    });

    it("stops an agent at 64 outgoing requests", async () => {
        const file = agentFile(
            "loop.ts",
            `export default async ({ pollinations }: any) => {
    for (let i = 0; i < 65; i++) await (await pollinations("/ping")).text();
    return new Response("done");
};`,
        );
        const response = await runAgentFile(file, "hi", baseUrl, "sk_test");
        expect(response.ok).toBe(false);
        expect(await response.text()).toContain("64 outgoing requests");
    });

    it("rejects URLs outside the Pollinations API", async () => {
        const file = agentFile(
            "external.ts",
            `export default async ({ pollinations }: any) => pollinations("https://example.com");`,
        );
        const response = await runAgentFile(file, "hi", baseUrl, "sk_test");
        expect(await response.text()).toContain("only accepts Pollinations");
    });
});

describe("agent types", () => {
    it("type-checks an example agent", () => {
        const tsc = createRequire(import.meta.url).resolve(
            "typescript/bin/tsc",
        );
        execFileSync(
            process.execPath,
            [tsc, "--noEmit", "-p", "tsconfig.json"],
            { cwd: join(import.meta.dirname, "../.."), timeout: 60_000 },
        );
    }, 120_000);
});
