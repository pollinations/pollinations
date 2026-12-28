import { POLLI_CLIENT } from "./client.js";
import { BASE_URL, ENTER_URL, MEDIA_URL, resolveApiKey } from "./config.js";
import { fail, printError } from "./output.js";

export class ApiError extends Error {
    constructor(
        public readonly status: number,
        message: string,
        public readonly body = "",
        /** Raw Retry-After header when the server sent one (429 responses). */
        public readonly retryAfter: string | null = null,
    ) {
        super(message);
        this.name = "ApiError";
    }
}

/** Show the server's recovery instructions, including the link for this key. */
export function paymentHint(status: number, body: string): string | null {
    if (status !== 402) return null;
    try {
        const result = JSON.parse(body);
        const message = result?.error?.message ?? result?.message;
        if (typeof message === "string" && message.trim())
            return message.trim();
    } catch {
        if (body.trim()) return body.trim();
    }
    return `Payment required. Check your balance and key budget at ${ENTER_URL}`;
}

export const requireKey = (): string => {
    const key = resolveApiKey();
    if (!key) {
        printError("Not logged in. Run: polli auth login");
        return fail(
            "Or pipe a key: printf '%s' '<your-key>' | polli auth login --with-token",
        );
    }
    return key;
};

// A login without these gets a 403 from every route that needs one. Say how
// to get the permission instead.
const PERMISSION_HINTS: Record<string, string> = {
    keys: "Your login didn't allow managing keys, agents and models. Use a key with account:keys, for example via `polli auth login --with-token`, or manage keys in the dashboard.",
    machines:
        'Your login didn\'t allow sandboxes or sites. Run `polli auth login` again and tick "Run hosted sandboxes".',
};

const permissionHint = (status: number, text: string) => {
    const permission =
        status === 403 && text.match(/'account:(keys|machines)'/)?.[1];
    if (!permission) return undefined;
    // Gen's sandbox refusal also links a page that adds it to this key.
    const grant = text.match(/https:\/\/[^\s"]+\/grant\?[^\s"]+/)?.[0];
    const hint = PERMISSION_HINTS[permission];
    return grant ? `${hint}\nOr allow it for this login: ${grant}` : hint;
};

interface RequestOptions {
    method?: string;
    body?: unknown;
    apiKey?: string;
    signal?: AbortSignal;
}

const send = async (
    baseUrl: string,
    path: string,
    options: RequestOptions = {},
): Promise<Response> => {
    const { method = "GET", body, apiKey, signal } = options;
    const key = resolveApiKey(apiKey);

    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Polli-Client": POLLI_CLIENT,
    };
    if (key) headers.Authorization = `Bearer ${key}`;

    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal,
    });

    if (!res.ok) {
        const text = await res.text().catch(() => "Unknown error");
        throw new ApiError(
            res.status,
            paymentHint(res.status, text) ??
                permissionHint(res.status, text) ??
                `${res.status} ${res.statusText}: ${text}`,
            text,
            res.headers?.get?.("retry-after") ?? null,
        );
    }

    return res;
};

const request = async <T>(
    baseUrl: string,
    path: string,
    options: RequestOptions = {},
): Promise<T> => {
    const res = await send(baseUrl, path, options);
    return res.json() as Promise<T>;
};

export const gen = <T>(path: string, options?: RequestOptions) =>
    request<T>(BASE_URL, path, options);

/** The media library lives on its own host, not on the gen API. */
export const media = <T>(path: string, options?: RequestOptions) =>
    request<T>(MEDIA_URL, path, options);

/** Same as `gen`, but returns the raw response body for non-JSON formats
 * (e.g. `format=csv` exports). */
export const genText = async (path: string, options?: RequestOptions) =>
    (await send(BASE_URL, path, options)).text();

/** Same as `gen`, but returns the response itself, e.g. to read a stream. */
export const genResponse = (path: string, options?: RequestOptions) =>
    send(BASE_URL, path, options);
