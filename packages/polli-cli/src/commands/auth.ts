import { Command, Option } from "commander";
import { ApiError, gen } from "../lib/api.js";
import {
    clearCredentials,
    ENTER_URL,
    LOGIN_CLIENT_ID,
    resolveApiKey,
    saveCredentials,
} from "../lib/config.js";
import {
    ExitSignal,
    fail,
    formatDollars,
    getOutputMode,
    printError,
    printInfo,
    printResult,
    printSuccess,
} from "../lib/output.js";
import { flavor } from "../lib/quotes.js";

type LoginOptions = {
    browser?: boolean;
    token?: string;
    withToken?: boolean;
};

interface ProfileResponse {
    githubUsername?: string | null;
    // Returned only for keys with account:profile, which device login grants.
    name?: string | null;
    image?: string | null;
}

// Accounts without a linked GitHub (e.g. Google sign-in) still have a name.
function profileName(profile: ProfileResponse): string {
    return profile.githubUsername ?? profile.name ?? "unknown";
}

interface BalanceResponse {
    balance?: number;
    accountBalance?: { total: number };
}

interface DeviceCodeResponse {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
}

interface DeviceTokenResponse {
    access_token?: string;
    error?: string;
    error_description?: string;
}

async function pollForToken(
    deviceCode: string,
    interval: number,
    deadline: number,
): Promise<DeviceTokenResponse> {
    let pollMs = Math.max(interval, 5) * 1000;

    while (Date.now() + pollMs < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;

        // Bound each request (including its body) by the code's remaining
        // lifetime. RFC 8628 §3.5 calls for slower polling after a timeout.
        const controller = new AbortController();
        const timeout = setTimeout(
            () => controller.abort(),
            Math.min(15_000, remaining),
        );
        let body: DeviceTokenResponse;
        try {
            const res = await fetch(`${ENTER_URL}/api/device/token`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    device_code: deviceCode,
                    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                }),
                redirect: "manual",
                signal: controller.signal,
            });
            body = (await res.json()) as DeviceTokenResponse;
            if (res.ok && body.access_token) return body;
        } catch (error) {
            if (!controller.signal.aborted && !(error instanceof TypeError)) {
                throw error;
            }
            pollMs *= 2;
            continue;
        } finally {
            clearTimeout(timeout);
        }
        if (body.error === "slow_down") {
            pollMs += 5_000;
            continue;
        }
        if (body.error === "authorization_pending") continue;
        return body;
    }

    return { error: "expired_token", error_description: "Device code expired" };
}

function storeKey(key: string): void {
    saveCredentials({ apiKey: key });
}

function assertApiKey(key: string): string {
    const trimmed = key.trim();
    if (!trimmed.startsWith("sk_")) {
        printError(
            "Invalid key format. Must start with sk_; pk_ App Keys only identify an app",
        );
        throw new ExitSignal(1);
    }
    return trimmed;
}

async function readStdinToken(): Promise<string> {
    if (process.stdin.isTTY) {
        printError(
            "--with-token expects a key on stdin, e.g. printf '%s' \"$KEY\" | polli auth login --with-token",
        );
        throw new ExitSignal(1);
    }

    let text = "";
    for await (const chunk of process.stdin) {
        text += chunk;
    }
    return text.trim();
}

// gen's response cache can answer an unauthenticated prompt, so a chat
// completion proves nothing — check the key itself.
export const keyIsValid = async (key: string) => {
    try {
        const info = await gen<{ valid: boolean }>("/account/key", {
            apiKey: key,
        });
        return info.valid === true;
    } catch (error) {
        if (error instanceof ApiError && error.status === 401) return false;
        throw error;
    }
};

async function authenticateWithKey(key: string): Promise<void> {
    const valid = await keyIsValid(key).catch((error) =>
        fail("Could not verify API key. Nothing was saved", error),
    );
    if (!valid) fail("Invalid API key. Nothing was saved.");
    storeKey(key);
    printSuccess("Authenticated. Key stored.");

    const label = await fetchProfileLabel(key);
    if (label) {
        printSuccess(label);
    } else {
        printInfo("Key verified, but profile details are unavailable.");
    }
    printInfo(flavor.login);
}

async function fetchProfileLabel(key: string): Promise<string | null> {
    const profile = await gen<ProfileResponse>("/account/profile", {
        apiKey: key,
    }).catch(() => null);
    if (!profile) return null;
    return `Logged in as ${profileName(profile)}`;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Validate device-flow verification_uri_complete before printing or passing
 * it to the OS URL launcher (`open`). Requires same-origin with `enterUrl`,
 * HTTPS (or loopback HTTP when `enterUrl` itself is loopback HTTP), and no
 * embedded credentials or ASCII control characters.
 */
export function validateVerificationUrl(
    rawUrl: unknown,
    enterUrl: string,
): string {
    if (
        typeof rawUrl !== "string" ||
        rawUrl.length === 0 ||
        Array.from(rawUrl).some((ch) => {
            const c = ch.charCodeAt(0);
            return c <= 0x1f || c === 0x7f;
        })
    ) {
        throw new Error("Invalid verification URL returned by server");
    }
    let parsed: URL;
    let expected: URL;
    try {
        parsed = new URL(rawUrl);
        expected = new URL(enterUrl);
    } catch {
        throw new Error("Malformed verification URL returned by server");
    }
    const isLoopbackHttp =
        expected.protocol === "http:" &&
        LOOPBACK_HOSTS.has(expected.hostname.toLowerCase());
    if (
        parsed.protocol !== "https:" &&
        !(isLoopbackHttp && parsed.protocol === "http:")
    ) {
        throw new Error(
            `Rejected verification URL with disallowed scheme: ${parsed.protocol}`,
        );
    }
    if (parsed.username || parsed.password) {
        throw new Error("Rejected verification URL with embedded credentials");
    }
    if (parsed.origin !== expected.origin) {
        throw new Error(
            `Rejected cross-origin verification URL: ${parsed.origin}`,
        );
    }
    return parsed.toString();
}

/** Run the browser device flow, store the resulting key, and return it. */
export async function loginWithDeviceFlow(
    opts: { browser?: boolean } = {},
): Promise<string> {
    printInfo("Requesting device code...");

    const res = await fetch(`${ENTER_URL}/api/device/code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            client_id: LOGIN_CLIENT_ID,
            scope: "generate profile usage keys machines",
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
    }).catch((err) => {
        printError(
            `Failed to start device flow: ${err instanceof Error ? err.message : err}`,
        );
        printInfo(
            "Fallback: printf '%s' '<your-key>' | polli auth login --with-token",
        );
        printInfo("Get your key at: https://enter.pollinations.ai/keys");
        throw new ExitSignal(1);
    });

    if (!res.ok) {
        printError(
            `Failed to start device flow: ${res.status} ${await res.text()}`,
        );
        throw new ExitSignal(1);
    }

    const deviceResp = (await res.json()) as DeviceCodeResponse;
    const deadline = Date.now() + deviceResp.expires_in * 1000;

    let url: string;
    try {
        url = validateVerificationUrl(
            deviceResp.verification_uri_complete,
            ENTER_URL,
        );
    } catch (err) {
        printError(
            `Failed to start device flow: ${err instanceof Error ? err.message : err}`,
        );
        throw new ExitSignal(1);
    }
    process.stderr.write(
        `\nYour code: ${deviceResp.user_code}\n\nOpen this URL in your browser:\n  ${url}\n`,
    );

    if (opts.browser !== false) {
        const open = (await import("open")).default;
        await open(url).catch(() =>
            printInfo("Could not open browser automatically."),
        );
    }

    printInfo("Waiting for approval...");
    const tokenResp = await pollForToken(
        deviceResp.device_code,
        deviceResp.interval,
        deadline,
    );

    if (!tokenResp.access_token) {
        let errMsg: string;
        switch (tokenResp.error) {
            case "access_denied":
                errMsg = "Access denied. You declined the authorization.";
                break;
            case "expired_token":
                errMsg = "Code expired. Run `polli auth login` to try again.";
                break;
            default:
                errMsg = `Login failed: ${tokenResp.error_description ?? tokenResp.error}`;
        }
        printError(errMsg);
        throw new ExitSignal(1);
    }

    const key = tokenResp.access_token;
    storeKey(key);
    printSuccess("Authenticated!");

    const label = await fetchProfileLabel(key);
    if (label) {
        printSuccess(label);
    } else {
        printInfo("Key stored. Could not fetch profile, but auth is complete.");
    }
    printInfo(flavor.login);
    return key;
}

const login = new Command("login")
    .description("Authenticate with Pollinations")
    .addOption(
        new Option(
            "--token <key>",
            "Secret API key (sk_) for direct auth",
        ).hideHelp(),
    )
    .option("--with-token", "Read an existing API key from stdin")
    .option("--no-browser", "Print URL instead of opening browser")
    .action(async (opts: LoginOptions) => {
        if (opts.token) {
            await authenticateWithKey(assertApiKey(opts.token));
        } else if (opts.withToken) {
            const key = assertApiKey(await readStdinToken());
            await authenticateWithKey(key);
        } else {
            await loginWithDeviceFlow({ browser: opts.browser });
        }
        if (getOutputMode() === "json") printResult({ authenticated: true });
    });

const logout = new Command("logout")
    .description("Clear stored credentials")
    .action(() => {
        clearCredentials();
        printSuccess("Logged out. Credentials cleared.");
        const envKey = Boolean(process.env.POLLINATIONS_API_KEY);
        if (envKey)
            printInfo("POLLINATIONS_API_KEY is still set and stays in use.");
        printInfo(flavor.logout);
        if (getOutputMode() === "json") {
            // The environment key still authenticates after the stored key is
            // gone, so an accurate result reports whether the caller remains
            // logged in.
            printResult({ authenticated: envKey, cleared: true });
        }
    });

export async function showAuthStatus(): Promise<void> {
    const key = resolveApiKey();
    if (!key) {
        printResult({
            authenticated: false,
            message: "Not logged in. Run: polli auth login",
        });
        throw new ExitSignal(1);
    }

    const masked = `${key.slice(0, 5)}...${key.slice(-6)}`;

    const rejectedKey = (error: unknown) =>
        error instanceof ApiError && error.status === 401 ? error : null;
    const [profile, balance] = await Promise.all([
        gen<ProfileResponse>("/account/profile", { apiKey: key }).catch(
            rejectedKey,
        ),
        gen<BalanceResponse>("/account/balance", { apiKey: key }).catch(
            rejectedKey,
        ),
    ]);

    if (profile instanceof ApiError || balance instanceof ApiError) {
        printResult({
            authenticated: false,
            key: masked,
            status: "API key rejected. Run: polli auth login",
        });
        throw new ExitSignal(1);
    }

    if (!profile && !balance) {
        printResult({
            authenticated: null,
            key: masked,
            status: "Could not verify API key. Retry later.",
        });
        throw new ExitSignal(1);
    }

    // `balance` is a budgeted key's remaining budget, not the wallet; the
    // wallet is in `accountBalance` (needs account:usage). Unbudgeted keys
    // see the wallet total in `balance`, so only list it when it differs.
    const wallet = balance?.accountBalance?.total;
    const keyBudget =
        balance?.balance !== wallet ? balance?.balance : undefined;
    // Scripts keep the `pollen` field; people read dollars.
    const human = getOutputMode() === "human";
    printResult({
        authenticated: true,
        key: masked,
        name: profile ? profileName(profile) : undefined,
        ...(human
            ? {
                  balance:
                      wallet === undefined ? "unknown" : formatDollars(wallet),
                  key_budget:
                      keyBudget === undefined
                          ? undefined
                          : formatDollars(keyBudget),
              }
            : { pollen: wallet ?? "unknown", key_budget: keyBudget }),
    });
}

const status = new Command("status")
    .description("Show current auth status and balance")
    .action(showAuthStatus);

export const authCommand = new Command("auth")
    .description("Login, logout, and check auth status")
    .addCommand(login)
    .addCommand(logout)
    .addCommand(status);

export const whoamiCommand = new Command("whoami")
    .description("Show current auth status and balance (alias of auth status)")
    .action(showAuthStatus);
