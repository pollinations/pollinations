import open from "open";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    clearCredentials,
    saveCredentials,
    setKeyOverride,
} from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import {
    authCommand,
    loginWithDeviceFlow,
    showAuthStatus,
    validateVerificationUrl,
} from "./auth.js";

vi.mock("../lib/config.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/config.js")>();
    return {
        ...actual,
        clearCredentials: vi.fn(),
        saveCredentials: vi.fn(),
    };
});

vi.mock("open", () => ({ default: vi.fn() }));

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
    it("reports unknown authentication and fails when neither check is available", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));

        await expect(showAuthStatus()).rejects.toEqual(new ExitSignal(1));
        expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
            authenticated: null,
            status: "Could not verify API key. Retry later.",
        });
    });

    it("still verifies authentication when only the balance check succeeds", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        vi.stubGlobal("fetch", async (url: string) =>
            url.endsWith("/account/balance")
                ? Response.json({ balance: 1, accountBalance: { total: 1 } })
                : Response.json({}, { status: 503 }),
        );

        await showAuthStatus();
        expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
            authenticated: true,
            pollen: 1,
        });
    });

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

describe("device polling network failures", () => {
    const deviceCode = {
        device_code: "private-test-code",
        user_code: "DEMO1234",
        verification_uri_complete: "https://example.test/authorize",
        interval: 5,
        expires_in: 60,
    };

    it("backs off after a connection failure and resumes polling", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const start = Date.now();
        const polls: number[] = [];
        vi.stubGlobal("fetch", async (target: string) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json(deviceCode);
            }
            if (!target.endsWith("/api/device/token")) {
                return Response.json({ githubUsername: "local-test" });
            }
            polls.push(Date.now() - start);
            if (polls.length === 1) throw new TypeError("fetch failed");
            if (polls.length === 2) {
                return Response.json(
                    { error: "authorization_pending" },
                    { status: 400 },
                );
            }
            return Response.json({ access_token: "sk_local_test" });
        });
        const result = loginWithDeviceFlow({ browser: false }).then(
            (key) => ({ key }),
            (error) => ({ error: String(error) }),
        );
        await vi.runAllTimersAsync();
        expect(await result).toEqual({ key: "sk_local_test" });
        expect(polls).toEqual([5_000, 15_000, 25_000]);
        expect(saveCredentials).toHaveBeenCalledExactlyOnceWith({
            apiKey: "sk_local_test",
        });
    });

    it("aborts a stalled token request at the device expiry", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const start = Date.now();
        let abortedAt: number | undefined;
        vi.stubGlobal("fetch", async (target: string, init?: RequestInit) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json({ ...deviceCode, expires_in: 10 });
            }
            return new Promise<Response>((resolve, reject) => {
                const timer = setTimeout(() => {
                    resolve(
                        Response.json(
                            { error: "access_denied" },
                            { status: 400 },
                        ),
                    );
                }, 30_000);
                init?.signal?.addEventListener(
                    "abort",
                    () => {
                        clearTimeout(timer);
                        abortedAt = Date.now() - start;
                        reject(init.signal?.reason);
                    },
                    { once: true },
                );
            });
        });
        const result = loginWithDeviceFlow({ browser: false }).then(
            () => null,
            (error) => error,
        );
        await vi.runAllTimersAsync();
        expect(await result).toEqual(new ExitSignal(1));
        expect(abortedAt).toBe(10_000);
        expect(Date.now() - start).toBe(10_000);
        expect(saveCredentials).not.toHaveBeenCalled();
    });

    it("does not retry a terminal OAuth denial", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        let polls = 0;
        vi.stubGlobal("fetch", async (target: string) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json(deviceCode);
            }
            polls++;
            return Response.json({ error: "invalid_grant" }, { status: 400 });
        });
        const result = expect(
            loginWithDeviceFlow({ browser: false }),
        ).rejects.toEqual(new ExitSignal(1));
        await vi.runAllTimersAsync();
        await result;
        expect(polls).toBe(1);
        expect(saveCredentials).not.toHaveBeenCalled();
    });
    it("retries a timed-out poll with exponential backoff", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const start = Date.now();
        const polls: number[] = [];
        vi.stubGlobal("fetch", async (target: string, init?: RequestInit) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json({ ...deviceCode, expires_in: 120 });
            }
            if (!target.endsWith("/api/device/token")) {
                return Response.json({ githubUsername: "local-test" });
            }
            polls.push(Date.now() - start);
            if (polls.length === 1) {
                return new Promise<Response>((_, reject) => {
                    init?.signal?.addEventListener(
                        "abort",
                        () => reject(init.signal?.reason),
                        { once: true },
                    );
                });
            }
            if (polls.length === 2) throw new TypeError("fetch failed");
            return Response.json({ access_token: "sk_local_test" });
        });
        const result = loginWithDeviceFlow({ browser: false });
        await vi.runAllTimersAsync();
        expect(await result).toBe("sk_local_test");
        expect(polls).toEqual([5_000, 30_000, 50_000]);
        expect(saveCredentials).toHaveBeenCalledExactlyOnceWith({
            apiKey: "sk_local_test",
        });
        expect(vi.getTimerCount()).toBe(0);
    });

    it("does not restart the code lifetime after opening the browser", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        vi.mocked(open).mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 12_000));
            return {} as Awaited<ReturnType<typeof open>>;
        });
        let polls = 0;
        vi.stubGlobal("fetch", async (target: string) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json({ ...deviceCode, expires_in: 10 });
            }
            polls++;
            return Response.json({ error: "access_denied" }, { status: 400 });
        });
        const result = expect(loginWithDeviceFlow()).rejects.toEqual(
            new ExitSignal(1),
        );
        await vi.runAllTimersAsync();
        await result;
        expect(polls).toBe(0);
        expect(saveCredentials).not.toHaveBeenCalled();
    });

    it("does not retry malformed JSON as a network timeout", async () => {
        vi.useFakeTimers();
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        let polls = 0;
        vi.stubGlobal("fetch", async (target: string) => {
            if (target.endsWith("/api/device/code")) {
                return Response.json(deviceCode);
            }
            polls++;
            return new Response("{", { status: 200 });
        });
        const result = expect(
            loginWithDeviceFlow({ browser: false }),
        ).rejects.toBeInstanceOf(SyntaxError);
        await vi.runAllTimersAsync();
        await result;
        expect(polls).toBe(1);
        expect(saveCredentials).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe("validateVerificationUrl", () => {
    const enterUrl = "https://enter.pollinations.ai";

    it("accepts valid same-origin HTTPS verification URLs", () => {
        const url = "https://enter.pollinations.ai/device?user_code=ABCD-1234";
        expect(validateVerificationUrl(url, enterUrl)).toBe(url);
    });

    it("allows loopback HTTP only when enterUrl itself is loopback HTTP", () => {
        const localEnter = "http://127.0.0.1:8787";
        const url = "http://127.0.0.1:8787/device?user_code=ABCD-1234";
        expect(validateVerificationUrl(url, localEnter)).toBe(url);
    });

    it("rejects non-HTTPS schemes including file, javascript, smb, and http", () => {
        for (const bad of [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "smb://example.com/share",
            "http://enter.pollinations.ai/device",
            "ms-msdt:/id",
        ]) {
            expect(() => validateVerificationUrl(bad, enterUrl)).toThrow();
        }
    });

    it("rejects cross-origin URLs, embedded credentials, control chars, and non-strings", () => {
        for (const bad of [
            "https://evil.example/device?user_code=ABCD-1234",
            "https://user:pass@enter.pollinations.ai/device",
            "https://enter.pollinations.ai/device\nInjected",
            "",
            null,
            undefined,
            123,
        ]) {
            expect(() => validateVerificationUrl(bad, enterUrl)).toThrow();
        }
    });
});
