import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// POLLINATIONS_ENV=staging points polli at staging, with a separate login.
const STAGING = process.env.POLLINATIONS_ENV === "staging";

const CONFIG_DIR = join(homedir(), ".pollinations");
const CREDENTIALS_FILE = join(
    CONFIG_DIR,
    STAGING ? "credentials.staging.json" : "credentials.json",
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
    // writeFileSync applies `mode` only at creation; a pre-existing file
    // (e.g. after a mode-flattening home copy or restore) keeps its old
    // permissions, so the owner-only guarantee is enforced on every write.
    chmodSync(CREDENTIALS_FILE, 0o600);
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

export const resolveApiKey = (flagKey?: string): string | undefined =>
    flagKey ??
    _keyOverride ??
    (process.env.POLLINATIONS_API_KEY || loadCredentials().apiKey);

export const BASE_URL =
    process.env.POLLINATIONS_BASE_URL ??
    (STAGING
        ? "https://staging.gen.pollinations.ai"
        : "https://gen.pollinations.ai");

export const ENTER_URL =
    process.env.POLLINATIONS_ENTER_URL ??
    (STAGING
        ? "https://staging.enter.pollinations.ai"
        : "https://enter.pollinations.ai");

// Staging has no copy of polli's app key, so staging logins skip attribution.
export const LOGIN_CLIENT_ID = STAGING ? undefined : "pk_VZF38YW4tQX36SEn";

export const MEDIA_URL =
    process.env.POLLINATIONS_MEDIA_URL ?? "https://media.pollinations.ai";
