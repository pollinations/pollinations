import { afterEach, describe, expect, it, vi } from "vitest";
import {
    clearCredentials,
    saveCredentials,
    setKeyOverride,
} from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { authCommand, loginWithDeviceFlow, showAuthStatus } from "./auth.js";

vi.mock("../lib/config.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/config.js")>();
    return {
        ...actual,
        clearCredentials: vi.fn(),
        saveCredentials: vi.fn(),
    };
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.mocked(clearCredentials).mockClear();
    vi.mocked(saveCredentials).mockClear();
    setKeyOverride(undefined);
    setOutputMode("human");
});

describe("device login output", () => {
    it.each(["human", "json"] as const)(
        "shows consent before polling in %s mode without exposing the device code",
        async (mode) => {
            vi.useFakeTimers();
            setOutputMode(mode);
            const stdout = vi
                .spyOn(process.stdout, "write")
                .mockImplementation(() => true);
            const stderr = vi
                .spyOn(process.stderr, "write")
                .mockImplementation(() => true);
            const url =
                "https://enter.pollinations.ai/device?user_code=DEMO1234";
            let consentVisibleBeforePoll = false;
            vi.stubGlobal("fetch", async (target: string) => {
                if (target.endsWith("/api/device/code")) {
                    return Response.json({
                        device_code: "private-device-code",
                        user_code: "DEMO1234",
                        verification_uri_complete: url,
                        expires_in: 15,
                        interval: 5,
                    });
                }
                consentVisibleBeforePoll = stderr.mock.calls
                    .map(([text]) => String(text))
                    .join("")
                    .includes(url);
                return Response.json(
                    { error: "access_denied" },
                    { status: 400 },
                );
            });

            const denied = expect(
                loginWithDeviceFlow({ browser: false }),
            ).rejects.toThrow(ExitSignal);
            await vi.runAllTimersAsync();
            await denied;

            expect(consentVisibleBeforePoll).toBe(true);
            const output = [...stdout.mock.calls, ...stderr.mock.calls]
                .map(([text]) => String(text))
                .join("");
            expect(output).toContain("DEMO1234");
            expect(output).not.toContain("private-device-code");
            expect(saveCredentials).not.toHaveBeenCalled();
        },
    );

    it("backs off for every subsequent poll after slow_down", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const start = Date.now();
        const polls: number[] = [];
        vi.stubGlobal("fetch", async (target: string) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json({
                    verification_uri_complete: "https://example.test/authorize",
                    user_code: "DEMO1234",
                    device_code: "private-device-code",
                    interval: 10,
                    expires_in: 60,
                });
            }
            polls.push(Date.now() - start);
            return Response.json(
                {
                    error: [
                        "slow_down",
                        "authorization_pending",
                        "access_denied",
                    ][polls.length - 1],
                },
                { status: 400 },
            );
        });
        const login = expect(
            loginWithDeviceFlow({ browser: false }),
        ).rejects.toThrow(ExitSignal);
        await vi.runAllTimersAsync();
        await login;
        expect(polls).toEqual([10_000, 25_000, 40_000]);
    });

    it.each(["command", "helper"] as const)(
        "keeps %s JSON output separate from credentials",
        async (caller) => {
            vi.useFakeTimers();
            setOutputMode("json");
            const stdout = vi
                .spyOn(process.stdout, "write")
                .mockImplementation(() => true);
            vi.spyOn(process.stderr, "write").mockImplementation(() => true);
            vi.stubGlobal("fetch", async (target: string) => {
                if (target.endsWith("/api/device/code")) {
                    return Response.json({
                        device_code: "private-device-code",
                        user_code: "DEMO1234",
                        verification_uri_complete:
                            "https://enter.pollinations.ai/device?user_code=DEMO1234",
                        expires_in: 15,
                        interval: 5,
                    });
                }
                return Response.json(
                    target.endsWith("/api/device/token")
                        ? { access_token: "sk_local_test" }
                        : { githubUsername: "local-test" },
                );
            });

            const login =
                caller === "command"
                    ? authCommand.parseAsync(["login", "--no-browser"], {
                          from: "user",
                      })
                    : loginWithDeviceFlow({ browser: false });
            await vi.runAllTimersAsync();
            await login;

            const output = stdout.mock.calls
                .map(([text]) => String(text))
                .join("");
            if (caller === "command")
                expect(JSON.parse(output)).toEqual({ authenticated: true });
            else expect(output).toBe("");
            expect(output).not.toContain("sk_local_test");
            expect(output).not.toContain("private-device-code");
            expect(saveCredentials).toHaveBeenCalledWith({
                apiKey: "sk_local_test",
            });
        },
    );
});

describe("auth status", () => {
    it("shows the wallet as pollen and the key budget separately", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal("fetch", async (url: string) =>
            Response.json(
                url.includes("/account/balance")
                    ? {
                          balance: 4.4691,
                          accountBalance: { total: 0, tier: 0, paid: 0 },
                      }
                    : { githubUsername: "test" },
            ),
        );

        await authCommand.parseAsync(["status"], { from: "user" });

        expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
            pollen: 0,
            key_budget: 4.4691,
        });
    });

    it("prints the wallet and key budget in dollars for people", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal("fetch", async (url: string) =>
            Response.json(
                url.includes("/account/balance")
                    ? {
                          balance: 4.4691,
                          accountBalance: { total: 2.5, tier: 0, paid: 2.5 },
                      }
                    : { githubUsername: "test" },
            ),
        );

        await authCommand.parseAsync(["status"], { from: "user" });

        const printed = stdout.mock.calls
            .map((call) => String(call[0]))
            .join("");
        expect(printed).toContain("balance: $2.50");
        expect(printed).toContain("key_budget: $4.47");
        expect(printed).not.toContain("pollen");
    });

    it("shows the profile name when no GitHub account is linked", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal("fetch", async (url: string) =>
            Response.json(
                url.includes("/account/balance")
                    ? { balance: 1, accountBalance: { total: 1 } }
                    : { githubUsername: null, name: "Ada Lovelace" },
            ),
        );

        await authCommand.parseAsync(["status"], { from: "user" });

        expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
            name: "Ada Lovelace",
        });
    });
});

describe("auth login with a key", () => {
    it("returns JSON after a verified key is stored without exposing it", async () => {
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal("fetch", async (target: string) =>
            Response.json(
                target.endsWith("/account/key")
                    ? { valid: true }
                    : { githubUsername: "local-test" },
            ),
        );
        await authCommand.parseAsync(["login", "--token", "sk_local_test"], {
            from: "user",
        });
        const output = stdout.mock.calls.map(([text]) => String(text)).join("");
        expect(JSON.parse(output)).toEqual({ authenticated: true });
        expect(output).not.toContain("sk_local_test");
        expect(saveCredentials).toHaveBeenCalledWith({
            apiKey: "sk_local_test",
        });
    });

    it("saves nothing when the API rejects the key", async () => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        vi.stubGlobal("fetch", async () => Response.json({}, { status: 401 }));

        await expect(
            authCommand.parseAsync(["login", "--token", "sk_invalid"], {
                from: "user",
            }),
        ).rejects.toThrow(ExitSignal);

        expect(saveCredentials).not.toHaveBeenCalled();
    });

    it("refuses a pk_ App Key before calling the API", async () => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        await expect(
            authCommand.parseAsync(["login", "--token", "pk_app"], {
                from: "user",
            }),
        ).rejects.toThrow(ExitSignal);

        expect(fetch).not.toHaveBeenCalled();
        expect(saveCredentials).not.toHaveBeenCalled();
    });
});

describe("auth logout", () => {
    const stdoutText = (write: { mock: { calls: unknown[][] } }) =>
        write.mock.calls.map(([text]) => String(text)).join("");

    it("emits a JSON result after clearing stored credentials", async () => {
        setOutputMode("json");
        vi.stubEnv("POLLINATIONS_API_KEY", "");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);

        await authCommand.parseAsync(["logout"], { from: "user" });

        expect(clearCredentials).toHaveBeenCalledOnce();
        expect(JSON.parse(stdoutText(stdout))).toEqual({
            authenticated: false,
            cleared: true,
        });
    });

    it("reports a remaining environment key as still authenticated", async () => {
        setOutputMode("json");
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_env_test");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);

        await authCommand.parseAsync(["logout"], { from: "user" });

        expect(clearCredentials).toHaveBeenCalledOnce();
        expect(JSON.parse(stdoutText(stdout))).toEqual({
            authenticated: true,
            cleared: true,
        });
    });
});

it("reports a revoked stored key as unauthenticated", async () => {
    setKeyOverride("sk_revoked");
    setOutputMode("json");
    vi.stubGlobal("fetch", async () =>
        Response.json({ error: "Invalid API key" }, { status: 401 }),
    );
    const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    // Scripts can check `polli auth status` with its exit code alone.
    await expect(showAuthStatus()).rejects.toEqual(new ExitSignal(1));
    expect(
        JSON.parse(stdout.mock.calls.map(([text]) => String(text)).join("")),
    ).toMatchObject({ authenticated: false });
    expect(saveCredentials).not.toHaveBeenCalled();
});
