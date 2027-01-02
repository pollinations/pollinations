import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { keysCommand } from "./keys.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

const cases = [
    {
        permissions: { account: ["profile", "usage"] },
        text: "account:profile|usage",
    },
    { permissions: { models: ["test-model"] }, text: "models:test-model" },
    {
        permissions: {
            models: ["first", "second", "third"],
            account: ["profile"],
        },
        text: "models:3 account:profile",
    },
    { permissions: { models: [], account: [] }, text: "models:none" },
    { permissions: { account: [] }, text: "-" },
    { permissions: null, text: null },
];

function prepare(permissions: unknown) {
    setKeyOverride("sk_test");
    const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({
            id: "test-id",
            key: "sk_test_response",
            name: "test",
            type: "secret",
            prefix: "sk",
            expiresAt: null,
            permissions,
            pollenBudget: null,
        }),
    );
    vi.stubGlobal("fetch", fetch);
    return { fetch, stdout, stderr };
}

describe("Quest balance only notice", () => {
    it.each([
        ["create", "--name", "test", "--quest-pollen-only"],
        ["create", "--name", "inherited"],
        ["update", "key-1", "--quest-pollen-only"],
    ])("explains skipped backups on %s %s %s", async (...args) => {
        const { fetch, stderr } = prepare(null);
        fetch.mockResolvedValue(
            Response.json({ id: "key-1", questPollenOnly: true }),
        );
        await keysCommand.parseAsync(args, { from: "user" });
        expect(stderr).toHaveBeenCalledWith(
            expect.stringContaining(
                "skips paid-only backups when the shared daily Quest budget cannot cover them. Realtime backups always charge your paid balance",
            ),
        );
    });

    it("keeps the notice out of JSON mode", async () => {
        const { stdout, stderr } = prepare(null);
        setOutputMode("json");
        await keysCommand.parseAsync(
            ["update", "key-1", "--quest-pollen-only"],
            { from: "user" },
        );
        expect(stderr).not.toHaveBeenCalled();
        expect(
            JSON.parse(
                stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
            ),
        ).toMatchObject({ id: "test-id" });
    });
});

describe("keys create permissions output", () => {
    it.each(cases)(
        "formats human permissions $permissions",
        async ({ permissions, text }) => {
            const { fetch, stdout } = prepare(permissions);
            await keysCommand.parseAsync(["create", "--name", "test"], {
                from: "user",
            });

            expect(fetch).toHaveBeenCalledOnce();
            const output = stdout.mock.calls
                .map(([chunk]) => String(chunk))
                .join("");
            expect(output).not.toContain("[object Object]");
            if (text === null) {
                expect(output).not.toContain("permissions:");
            } else {
                expect(output).toContain(`permissions: ${text}`);
            }
        },
    );

    it.each(cases)(
        "preserves JSON permissions $permissions",
        async ({ permissions }) => {
            const { stdout } = prepare(permissions);
            setOutputMode("json");
            await keysCommand.parseAsync(["create", "--name", "test"], {
                from: "user",
            });

            const output = stdout.mock.calls
                .map(([chunk]) => String(chunk))
                .join("");
            expect(JSON.parse(output).permissions).toEqual(permissions);
        },
    );
});

describe("keys list permissions output", () => {
    it("keeps the existing compact permissions format", async () => {
        const { fetch, stdout } = prepare(null);
        fetch.mockResolvedValue(
            Response.json({
                data: [
                    {
                        id: "test-id",
                        name: "test",
                        prefix: "sk",
                        permissions: {
                            models: ["first", "second", "third"],
                            account: ["profile"],
                        },
                        pollenBalance: null,
                        expiresAt: null,
                        enabled: true,
                    },
                ],
            }),
        );
        await keysCommand.parseAsync(["list"], { from: "user" });

        const output = stdout.mock.calls
            .map(([chunk]) => String(chunk))
            .join("");
        expect(output).toContain("models:3 account:profile");
        expect(output).not.toContain("[object Object]");
    });

    it("explains how to get account:keys when the login lacks it", async () => {
        const { fetch } = prepare(null);
        let stderr = "";
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            stderr += String(value);
            return true;
        });
        fetch.mockResolvedValue(
            Response.json(
                {
                    status: 403,
                    success: false,
                    error: {
                        code: "FORBIDDEN",
                        message:
                            "API key does not have 'account:keys' permission",
                    },
                },
                { status: 403 },
            ),
        );

        await expect(
            keysCommand.parseAsync(["list"], { from: "user" }),
        ).rejects.toMatchObject({ code: 1 });

        expect(stderr).toContain(
            "Use a key with account:keys, for example via `polli auth login --with-token`, or manage keys in the dashboard.",
        );
        expect(stderr).not.toContain("403");
    });

    it("prints the whole key id with --verbose, as update and revoke need it", async () => {
        const { fetch, stdout } = prepare(null);
        const id = "0123456789abcdef0123456789abcdef";
        fetch.mockResolvedValue(
            Response.json({
                data: [{ id, name: "test", prefix: "sk", enabled: true }],
            }),
        );
        await keysCommand.parseAsync(["list", "--verbose"], { from: "user" });

        expect(
            stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
        ).toContain(id);
    });
});

describe("keys info permissions", () => {
    it("names empty permission lists instead of printing blanks", async () => {
        setKeyOverride("sk_test");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json({
                    valid: true,
                    type: "secret",
                    permissions: { models: [], account: [] },
                }),
            ),
        );
        setOutputMode("json");
        await keysCommand.parseAsync(["info"], { from: "user" });
        const out = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
        expect(out.model_restrictions).toBe("no models");
        expect(out.account_permissions).toBe("none");
    });
});

describe("keys create --expires-in validation", () => {
    it.each([3600, 366 * 86400])(
        "forwards valid expiresIn %i seconds",
        async (seconds) => {
            const { fetch } = prepare(null);
            await keysCommand.parseAsync(
                ["create", "--name", "test", "--expires-in", String(seconds)],
                { from: "user" },
            );

            expect(fetch).toHaveBeenCalledOnce();
            const body = JSON.parse(fetch.mock.calls[0][1]?.body as string);
            expect(body.expiresIn).toBe(seconds);
        },
    );

    it.each(["0", "-10", "abc", "1.5", "", "9000000000000"])(
        "rejects invalid expiresIn %s",
        async (invalidValue) => {
            const { fetch } = prepare(null);
            await expect(
                keysCommand.parseAsync(
                    ["create", "--name", "test", "--expires-in", invalidValue],
                    { from: "user" },
                ),
            ).rejects.toThrow();
            expect(fetch).not.toHaveBeenCalled();
        },
    );
});

describe("keys create --budget validation", () => {
    it.each(["", " ", "-1", "abc"])(
        "rejects invalid budget %j",
        async (invalidValue) => {
            const { fetch } = prepare(null);
            await expect(
                keysCommand.parseAsync(
                    ["create", "--name", "test", "--budget", invalidValue],
                    { from: "user" },
                ),
            ).rejects.toThrow();
            expect(fetch).not.toHaveBeenCalled();
        },
    );
});

describe("keys revoke", () => {
    it("emits the revoked key id as JSON", async () => {
        const { fetch, stdout } = prepare(null);
        fetch.mockResolvedValue(Response.json({ success: true }));
        setOutputMode("json");

        await keysCommand.parseAsync(["revoke", "key-1"], { from: "user" });

        const [url, init] = fetch.mock.calls[0];
        expect(url).toMatch(/\/account\/keys\/key-1$/);
        expect(init.method).toBe("DELETE");
        expect(
            JSON.parse(
                stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
            ),
        ).toEqual({ id: "key-1" });
    });
});

describe("keys update", () => {
    it("prints the updated budget, expiry and quest-only flag as JSON", async () => {
        const { fetch, stdout } = prepare(null);
        setOutputMode("json");
        fetch.mockResolvedValue(
            Response.json({
                id: "key-1",
                name: "bot",
                expiresAt: "2027-01-01T00:00:00.000Z",
                permissions: null,
                pollenBalance: 0,
                questPollenOnly: true,
            }),
        );

        await keysCommand.parseAsync(["update", "key-1", "--budget", "0"], {
            from: "user",
        });

        expect(
            JSON.parse(
                stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
            ),
        ).toMatchObject({
            expires: "2027-01-01T00:00:00.000Z",
            budget: 0,
            quest_pollen_only: true,
        });
    });

    it("sends only the model list", async () => {
        const { fetch, stdout } = prepare({ models: ["text", "flux"] });
        await keysCommand.parseAsync(
            ["update", "key-1", "--models", "flux", "text"],
            { from: "user" },
        );

        const [url, init] = fetch.mock.calls[0];
        expect(url).toMatch(/\/account\/keys\/key-1$/);
        expect(init.method).toBe("PATCH");
        expect(JSON.parse(String(init.body))).toEqual({
            allowedModels: ["flux", "text"],
        });
        const output = stdout.mock.calls
            .map(([chunk]) => String(chunk))
            .join("");
        expect(output).toContain("permissions: models:text|flux");
    });

    it.each([
        [
            ["--name", "bot", "--description", "nightly"],
            { name: "bot", description: "nightly" },
        ],
        [["--all-models"], { allowedModels: null }],
        [["--no-models"], { allowedModels: [] }],
        [["--budget", "5"], { pollenBudget: 5 }],
        [["--no-budget"], { pollenBudget: null }],
        [["--no-expiry"], { expiresAt: null }],
        [
            ["--permissions", "profile", "usage"],
            { accountPermissions: ["profile", "usage"] },
        ],
        [["--no-permissions"], { accountPermissions: null }],
        [["--quest-pollen-only"], { questPollenOnly: true }],
        [["--no-quest-pollen-only"], { questPollenOnly: false }],
        [
            ["--budget", "0", "--description", ""],
            { pollenBudget: 0, description: "" },
        ],
    ])("sends only the changed fields for %j", async (args, body) => {
        const { fetch } = prepare(null);
        await keysCommand.parseAsync(["update", "key-1", ...args], {
            from: "user",
        });

        const [, init] = fetch.mock.calls[0];
        expect(JSON.parse(String(init.body))).toEqual(body);
    });

    it("turns --expires-in into an expiry date", async () => {
        const { fetch } = prepare(null);
        vi.spyOn(Date, "now").mockReturnValue(1500);
        await keysCommand.parseAsync(
            ["update", "key-1", "--expires-in", "3600", "--budget", "5"],
            { from: "user" },
        );

        const [, init] = fetch.mock.calls[0];
        expect(JSON.parse(String(init.body))).toEqual({
            pollenBudget: 5,
            expiresAt: "1970-01-01T01:00:01.000Z",
        });
    });

    it.each([
        ["without an option", ["update", "key-1"]],
        [
            "with both model options",
            ["update", "key-1", "--models", "text", "--all-models"],
        ],
        [
            "with --no-models and --all-models",
            ["update", "key-1", "--no-models", "--all-models"],
        ],
        [
            "with both expiry options",
            ["update", "key-1", "--expires-in", "60", "--no-expiry"],
        ],
        ["with an invalid budget", ["update", "key-1", "--budget", "-1"]],
        [
            "with an expiry past year 9999",
            ["update", "key-1", "--expires-in", "300000000000"],
        ],
        [
            "with an expiry past the date range",
            ["update", "key-1", "--expires-in", "9000000000000"],
        ],
    ])("rejects an update %s", async (_label, args) => {
        const { fetch } = prepare(null);
        await expect(
            keysCommand.parseAsync(args, { from: "user" }),
        ).rejects.toThrow(ExitSignal);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe("keys list empty output", () => {
    it("prints a JSON array for an empty successful list", async () => {
        const { fetch, stdout } = prepare(null);
        setOutputMode("json");
        fetch.mockResolvedValue(Response.json({ data: [] }));

        await keysCommand.parseAsync(["list"], { from: "user" });

        const output = stdout.mock.calls
            .map(([chunk]) => String(chunk))
            .join("");
        expect(output).toBe("[]\n");
        expect(JSON.parse(output)).toEqual([]);
    });

    it("keeps the human-readable empty-list message", async () => {
        const { fetch, stdout } = prepare(null);
        const stderr = vi.mocked(process.stderr.write);
        fetch.mockResolvedValue(Response.json({ data: [] }));

        await keysCommand.parseAsync(["list"], { from: "user" });

        expect(stdout).not.toHaveBeenCalled();
        expect(
            stderr.mock.calls.map(([chunk]) => String(chunk)).join(""),
        ).toContain("No API keys found.");
    });

    it("preserves non-empty JSON rows without table formatting", async () => {
        const { fetch, stdout } = prepare(null);
        setOutputMode("json");
        const rows = [{ id: "test-id", name: "example", enabled: true }];
        fetch.mockResolvedValue(Response.json({ data: rows }));

        await keysCommand.parseAsync(["list"], { from: "user" });

        const output = stdout.mock.calls
            .map(([chunk]) => String(chunk))
            .join("");
        expect(JSON.parse(output)).toEqual(rows);
    });

    it("does not report an authorization failure as an empty list", async () => {
        const { fetch, stdout } = prepare(null);
        setOutputMode("json");
        fetch.mockResolvedValue(
            Response.json({ error: "Forbidden" }, { status: 403 }),
        );

        await expect(
            keysCommand.parseAsync(["list"], { from: "user" }),
        ).rejects.toMatchObject({ code: 1 });
        expect(stdout).not.toHaveBeenCalled();
    });
    it.each([{}, { data: null }, { data: {} }])(
        "rejects an invalid list envelope in JSON mode: %j",
        async (payload) => {
            const { fetch, stdout } = prepare(null);
            setOutputMode("json");
            fetch.mockResolvedValue(Response.json(payload));

            await expect(
                keysCommand.parseAsync(["list"], { from: "user" }),
            ).rejects.toMatchObject({ code: 1 });
            expect(stdout).not.toHaveBeenCalled();
        },
    );
});
