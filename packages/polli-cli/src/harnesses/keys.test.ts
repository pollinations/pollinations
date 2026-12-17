import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import type { HarnessContext } from "./types.js";

let server: Server;
let resolveHarnessKey: typeof import("./keys.js").resolveHarnessKey;
let revokeHarnessKeys: typeof import("./keys.js").revokeHarnessKeys;
let harnessKeyIds: typeof import("./keys.js").harnessKeyIds;
let fetchHarnessModels: typeof import("./models.js").fetchHarnessModels;
let setKeyOverride: typeof import("../lib/config.js").setKeyOverride;
const requests: string[] = [];
const createdNames: string[] = [];
const createdBodies: Record<string, unknown>[] = [];
const revoked: string[] = [];
// Key id -> authorization header that minted it. The server scopes key
// lookups to the caller's account (eq(apikeyTable.referenceId, user.id)),
// so a DELETE under a different login gets 404 while the key stays live.
const keyOwners = new Map<string, string>();
const previousBaseUrl = process.env.POLLINATIONS_BASE_URL;

beforeAll(async () => {
    server = createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        if (request.url === "/v1/models") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    data: [
                        {
                            id: "chat",
                            // Collides with the next model's exact ID.
                            aliases: ["publisher/chat"],
                            input_modalities: ["text"],
                            output_modalities: ["text"],
                            supported_endpoints: ["/v1/chat/completions"],
                            tools: true,
                            context_length: 100,
                        },
                        {
                            id: "publisher/chat",
                            aliases: ["chat-alias"],
                            input_modalities: ["text"],
                            output_modalities: ["text"],
                            supported_endpoints: ["/v1/chat/completions"],
                            tools: true,
                            context_length: 200,
                        },
                        {
                            id: "owner/community-chat",
                            community: true,
                            input_modalities: ["text"],
                            output_modalities: ["text"],
                            supported_endpoints: ["/v1/chat/completions"],
                            tools: true,
                            context_length: 300,
                        },
                        {
                            id: "realtime",
                            input_modalities: ["text"],
                            output_modalities: ["text"],
                            supported_endpoints: ["/v1/realtime"],
                            tools: true,
                            context_length: 100,
                        },
                    ],
                }),
            );
            return;
        }
        // The polli login on a Mac can create keys; the one gen writes into a
        // sandbox can't, and one with a budget would have to split it.
        const login = {
            "Bearer sk_mac_login": ["profile", "usage", "keys", "machines"],
            "Bearer sk_sandbox_login": ["profile", "usage", "machines"],
            "Bearer sk_budget_login": ["profile", "usage", "keys", "machines"],
        }[request.headers.authorization ?? ""];
        if (request.url === "/account/key" && login) {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    valid: true,
                    permissions: { account: login },
                    pollenBudget:
                        request.headers.authorization ===
                        "Bearer sk_budget_login"
                            ? 5
                            : null,
                }),
            );
            return;
        }
        if (request.method === "POST" && request.url === "/account/keys") {
            let body = "";
            request.on("data", (chunk) => {
                body += chunk;
            });
            request.on("end", () => {
                const parsed = JSON.parse(body);
                createdNames.push(parsed.name);
                createdBodies.push(parsed);
                const id = `key-${createdNames.length}`;
                keyOwners.set(id, request.headers.authorization ?? "");
                response.writeHead(200, { "Content-Type": "application/json" });
                response.end(
                    JSON.stringify({
                        id,
                        key: "sk_harness",
                        expiresAt: parsed.expiresIn
                            ? new Date(
                                  Date.now() + parsed.expiresIn * 1000,
                              ).toISOString()
                            : null,
                    }),
                );
            });
            return;
        }
        if (
            request.method === "DELETE" &&
            request.url?.startsWith("/account/keys/")
        ) {
            const id = request.url.split("/").pop() ?? "";
            if (
                revoked.includes(id) ||
                keyOwners.get(id) !== (request.headers.authorization ?? "")
            ) {
                response.writeHead(404, { "Content-Type": "application/json" });
                response.end('{"error":"not found"}');
                return;
            }
            revoked.push(id);
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end('{"success":true}');
            return;
        }
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end('{"error":"temporarily unavailable"}');
    });
    await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
        throw new Error("No test port");
    process.env.POLLINATIONS_BASE_URL = `http://127.0.0.1:${address.port}`;
    ({ resolveHarnessKey, revokeHarnessKeys, harnessKeyIds } = await import(
        "./keys.js"
    ));
    ({ fetchHarnessModels } = await import("./models.js"));
    ({ setKeyOverride } = await import("../lib/config.js"));
});

describe("Vibe setup with the harness API helpers", () => {
    let home: string;
    let ctx: HarnessContext;
    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "polli-vibe-on-"));
        const bin = join(home, "bin");
        mkdirSync(bin);
        writeFileSync(
            join(bin, process.platform === "win32" ? "vibe.exe" : "vibe"),
            "",
            { mode: 0o755 },
        );
        ctx = { home, env: { PATH: bin, PATHEXT: ".EXE" } };
        requests.length = 0;
        createdNames.length = 0;
        setKeyOverride("sk_mac_login");
    });
    afterEach(() => {
        setKeyOverride(undefined);
        requests.length = 0;
        rmSync(home, { recursive: true, force: true });
    });

    it("resolves model aliases, creates a dedicated Vibe key and configures the catalog", async () => {
        const { vibe } = await import("./vibe.js");
        await expect(
            vibe.on(ctx, { model: "chat-alias", browser: false }),
        ).resolves.toMatchObject({ configured: true, model: "publisher/chat" });
        expect(requests).toEqual([
            "GET /v1/models",
            "GET /account/key",
            "POST /account/keys",
        ]);
        expect(createdNames).toEqual(["polli-harness-vibe"]);
        const config = parse(
            readFileSync(join(home, ".vibe", "config.toml"), "utf8"),
        );
        expect(config.models).toHaveLength(2);
        expect(config.active_model).toBe("pollinations/publisher/chat");
        expect(vibe.off(ctx).outcome).toBe("restored");
    });

    it("rejects conflicting configuration before requesting a new key", async () => {
        const { vibe } = await import("./vibe.js");
        mkdirSync(join(home, ".vibe"));
        writeFileSync(
            join(home, ".vibe", "config.toml"),
            '[[providers]]\nname = "pollinations"\napi_base = "https://example.com/v1"\n',
        );
        await expect(vibe.on(ctx, { model: "chat" })).rejects.toThrow(
            "different settings",
        );
        expect(requests).toEqual(["GET /v1/models"]);
        expect(createdNames).toEqual([]);
    });
});

afterAll(async () => {
    if (previousBaseUrl === undefined) delete process.env.POLLINATIONS_BASE_URL;
    else process.env.POLLINATIONS_BASE_URL = previousBaseUrl;
    await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
    );
});

describe("harness keys", () => {
    let home: string;
    let ctx: HarnessContext;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "polli-harness-keys-"));
        ctx = { home, env: {} };
        requests.length = 0;
        createdNames.length = 0;
        createdBodies.length = 0;
        revoked.length = 0;
        keyOwners.clear();
        setKeyOverride("sk_mac_login");
    });
    afterEach(() => {
        setKeyOverride(undefined);
        rmSync(home, { recursive: true, force: true });
    });

    const resolve = (
        options: Record<string, unknown>,
        existingKey: string | null = null,
    ) =>
        resolveHarnessKey(ctx, { id: "pi", label: "Pi", existingKey }, options);

    it("does not mint a replacement when validation is unavailable", async () => {
        await expect(resolve({}, "sk_existing")).rejects.toMatchObject({
            status: 503,
        });
        expect(requests).toEqual(["GET /account/key"]);
    });

    it.each([
        [
            "sk_mac_login",
            "sk_harness",
            ["GET /account/key", "POST /account/keys"],
        ],
        ["sk_sandbox_login", "sk_sandbox_login", ["GET /account/key"]],
        ["sk_budget_login", "sk_budget_login", ["GET /account/key"]],
    ])("with the login %s, the harness uses %s", async (login, key, calls) => {
        setKeyOverride(login);
        await expect(resolve({})).resolves.toBe(key);
        expect(requests).toEqual(calls);
    });

    it("mints a key with the requested limits instead of reusing the stored one", async () => {
        await expect(
            resolve(
                { expiresIn: "3600", budget: "1.5", models: ["text"] },
                "sk_still_valid",
            ),
        ).resolves.toBe("sk_harness");

        expect(createdBodies).toEqual([
            {
                name: "polli-harness-pi",
                type: "secret",
                expiresIn: 3600,
                pollenBudget: 1.5,
                allowedModels: ["text"],
            },
        ]);
        expect(harnessKeyIds(ctx, "pi")).toEqual(["key-1"]);
        expect(requests).toEqual(["GET /account/key", "POST /account/keys"]);
    });

    it("records each key it mints, and revokes the ones asked for", async () => {
        await resolve({ expiresIn: "600" });
        await resolve({ expiresIn: "600" });
        expect(harnessKeyIds(ctx, "pi")).toEqual(["key-1", "key-2"]);

        await expect(revokeHarnessKeys(ctx, "pi", ["key-1"])).resolves.toBe(1);
        expect(revoked).toEqual(["key-1"]);
        expect(harnessKeyIds(ctx, "pi")).toEqual(["key-2"]);

        await expect(revokeHarnessKeys(ctx, "pi")).resolves.toBe(1);
        expect(harnessKeyIds(ctx, "pi")).toEqual([]);
    });

    it("does not count a foreign-account key as revoked on a scoped 404", async () => {
        await resolve({ expiresIn: "600" }); // minted under sk_mac_login
        setKeyOverride("sk_other_login"); // then the user switches accounts

        await expect(revokeHarnessKeys(ctx, "pi", ["key-1"])).resolves.toBe(0);
        expect(revoked).toEqual([]); // the server never deleted it
        expect(harnessKeyIds(ctx, "pi")).toEqual([]);
    });

    it("splits a budgeted login when --budget is given", async () => {
        setKeyOverride("sk_budget_login");

        await expect(resolve({ budget: "1" })).resolves.toBe("sk_harness");
        expect(createdBodies).toMatchObject([{ pollenBudget: 1 }]);
    });

    it.each([
        ["sk_sandbox_login", "can create keys"],
        ["sk_budget_login", "--budget"],
    ])(
        "refuses to hand the login %s to the harness when limits are set",
        async (login, message) => {
            setKeyOverride(login);

            await expect(resolve({ expiresIn: "600" })).rejects.toThrow(
                message,
            );
            expect(createdBodies).toEqual([]);
            expect(harnessKeyIds(ctx, "pi")).toEqual([]);
        },
    );
});

describe("harness models", () => {
    it("only includes models supporting chat completions", async () => {
        await expect(fetchHarnessModels("chat")).resolves.toEqual({
            model: "chat",
            models: [
                { id: "chat", contextWindow: 100, input: ["text"] },
                {
                    id: "publisher/chat",
                    contextWindow: 200,
                    input: ["text"],
                },
            ],
        });
    });

    it("resolves an alias to the canonical model ID", async () => {
        await expect(fetchHarnessModels("chat-alias")).resolves.toMatchObject({
            model: "publisher/chat",
        });
    });

    it("prefers an exact ID over another model's alias", async () => {
        await expect(
            fetchHarnessModels("publisher/chat"),
        ).resolves.toMatchObject({ model: "publisher/chat" });
    });

    it.each(["missing", "realtime", "owner/community-chat"])(
        "rejects an unavailable harness model: %s",
        async (model) => {
            await expect(fetchHarnessModels(model)).rejects.toThrow(
                `Model "${model}" is not a tool-calling text model. Run: polli models`,
            );
        },
    );
});

describe("harness key files with foreign shapes", () => {
    let home: string;
    let ctx: HarnessContext;
    let errors: string[];

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "polli-harness-shapes-"));
        ctx = { home, env: {} };
        requests.length = 0;
        createdNames.length = 0;
        createdBodies.length = 0;
        revoked.length = 0;
        errors = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            errors.push(String(value));
            return true;
        });
        setKeyOverride("sk_mac_login");
    });

    afterEach(() => {
        vi.restoreAllMocks();
        setKeyOverride(undefined);
        rmSync(home, { recursive: true, force: true });
    });

    const writeKeyFile = (content: string) => {
        mkdirSync(join(home, ".pollinations"), { recursive: true });
        writeFileSync(
            join(home, ".pollinations", "harness-keys.json"),
            content,
        );
    };
    const readKeyFile = () =>
        readFileSync(join(home, ".pollinations", "harness-keys.json"), "utf-8");
    const warnings = () => errors.filter((line) => line.includes("warn:"));

    it.each([
        "null",
        "[]",
        '"str"',
        "42",
        '{"pi":"abc123"}',
        '{"pi":[1,2]}',
        "{",
    ])(
        "treats a %s-shaped key file as no keys instead of crashing",
        (content) => {
            writeKeyFile(content);
            expect(() => harnessKeyIds(ctx, "pi")).not.toThrow();
            expect(harnessKeyIds(ctx, "pi")).toEqual([]);
        },
    );

    it("warns and skips revocation when the recorded ids are unreadable", async () => {
        writeKeyFile('{"pi":');
        await expect(revokeHarnessKeys(ctx, "pi")).resolves.toBe(0);
        expect(revoked).toEqual([]);
        expect(warnings().join("\n")).toContain("harness-keys.json");
        expect(warnings().join("\n")).toContain("polli keys revoke");
    });

    it("warns instead of deleting per character when ids are not a string array", async () => {
        writeKeyFile('{"pi":"abc123"}');
        await expect(revokeHarnessKeys(ctx, "pi")).resolves.toBe(0);
        expect(revoked).toEqual([]);
        expect(warnings().join("\n")).toContain("harness-keys.json");
    });

    it("keeps a healthy file silent and other harnesses' ids intact", async () => {
        keyOwners.set("key-1", "Bearer sk_mac_login");
        writeKeyFile('{"pi":["key-1"],"codex":["key-2"]}');
        await expect(revokeHarnessKeys(ctx, "pi")).resolves.toBe(1);
        expect(revoked).toEqual(["key-1"]);
        expect(warnings()).toEqual([]);
        expect(JSON.parse(readKeyFile())).toEqual({ codex: ["key-2"] });
    });

    it("stays silent when no key file exists", async () => {
        await expect(revokeHarnessKeys(ctx, "pi")).resolves.toBe(0);
        expect(revoked).toEqual([]);
        expect(warnings()).toEqual([]);
    });

    it("overwrites a foreign-shaped file with a clean one when minting", async () => {
        writeKeyFile('"str"');
        await expect(
            resolveHarnessKey(
                ctx,
                { id: "pi", label: "Pi", existingKey: null },
                { expiresIn: "600" },
            ),
        ).resolves.toBe("sk_harness");
        expect(harnessKeyIds(ctx, "pi")).toEqual(["key-1"]);
        expect(JSON.parse(readKeyFile())).toEqual({ pi: ["key-1"] });
    });
});
