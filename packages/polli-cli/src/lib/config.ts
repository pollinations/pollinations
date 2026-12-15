import {
    existsSync,
    mkdirSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Existing E2B sandboxes still use staging.*.pollinations.ai.
const STAGING = process.env.POLLINATIONS_ENV === "staging";
const ISOLATED = process.env.POLLINATIONS_ENV === "isolated-staging";

const CONFIG_DIR = join(homedir(), ".pollinations");
const CREDENTIALS_FILE = join(
    CONFIG_DIR,
    ISOLATED
        ? "credentials.isolated-staging.json"
        : STAGING
          ? "credentials.staging.json"
          : "credentials.json",
);

export interface PolliCredentials {
    apiKey?: string;
}

export const loadCredentials = (): PolliCredentials => {
    if (!existsSync(CREDENTIALS_FILE)) return {};
    try {
        const parsed = JSON.parse(
            readFileSync(CREDENTIALS_FILE, "utf-8"),
        ) as PolliCredentials | null;
        return typeof parsed?.apiKey === "string"
            ? { apiKey: parsed.apiKey }
            : {};
    } catch {
        return {};
    }
};

export const saveCredentials = (creds: PolliCredentials) => {
    if (!existsSync(CONFIG_DIR)) {
        mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    }
    writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
    });
};

export const clearCredentials = () => {
    try {
        unlinkSync(CREDENTIALS_FILE);
    } catch {
        // file didn't exist
    }
};

let _keyOverride: string | undefined;

export const setKeyOverride = (key: string | undefined) => {
    _keyOverride = key;
};

// Do not inherit a production key or URL overrides in isolated staging.
const env: NodeJS.ProcessEnv = ISOLATED
    ? {
          POLLINATIONS_BASE_URL: "https://gen.pollinations.dev",
          POLLINATIONS_ENTER_URL: "https://enter.pollinations.dev",
          POLLINATIONS_MEDIA_URL: "https://media.pollinations.dev",
      }
    : process.env;

export const envApiKey = () => env.POLLINATIONS_API_KEY;

export const resolveApiKey = (flagKey?: string): string | undefined =>
    flagKey ?? _keyOverride ?? (envApiKey() || loadCredentials().apiKey);

export const BASE_URL =
    env.POLLINATIONS_BASE_URL ??
    (STAGING
        ? "https://staging.gen.pollinations.ai"
        : "https://gen.pollinations.ai");

export const ENTER_URL =
    env.POLLINATIONS_ENTER_URL ??
    (STAGING
        ? "https://staging.enter.pollinations.ai"
        : "https://enter.pollinations.ai");

// Staging has no copy of polli's app key, so staging logins skip attribution.
export const LOGIN_CLIENT_ID =
    STAGING || ISOLATED ? undefined : "pk_VZF38YW4tQX36SEn";

export const MEDIA_URL =
    env.POLLINATIONS_MEDIA_URL ?? "https://media.pollinations.ai";

export const authTarget = {
    environment: ISOLATED
        ? "isolated-staging"
        : env.POLLINATIONS_BASE_URL || env.POLLINATIONS_ENTER_URL
          ? "custom"
          : STAGING
            ? "staging"
            : "production",
    host: URL.canParse(BASE_URL) ? new URL(BASE_URL).host : "invalid",
    login_host: URL.canParse(ENTER_URL) ? new URL(ENTER_URL).host : "invalid",
};
