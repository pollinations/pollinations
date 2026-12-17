import { HTTPException } from "hono/http-exception";

// Scripts in our Workers for Platforms dispatch namespaces: code agents and
// user sites.
type DispatchEnv = { CLOUDFLARE_ACCOUNT_ID: string };

export const CLOUDFLARE_API_TIMEOUT_MS = 30_000;
export const MAX_CLOUDFLARE_ERROR_BODY_BYTES = 64 * 1024;

export function cloudflareAccountUrl(env: DispatchEnv, path: string) {
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}${path}`;
}

export function dispatchScriptUrl(
    env: DispatchEnv,
    namespace: string,
    name: string,
) {
    return cloudflareAccountUrl(
        env,
        `/workers/dispatch/namespaces/${encodeURIComponent(namespace)}/scripts/${encodeURIComponent(name)}`,
    );
}

/**
 * Performs a Cloudflare API request with manual redirect handling (so bearer
 * tokens are never forwarded across 3xx redirects), a bounded timeout, and
 * normalized 502 error handling on network/timeout failures.
 */
export async function cloudflareFetch(
    url: string,
    init: RequestInit,
    action: string,
    timeoutMs = CLOUDFLARE_API_TIMEOUT_MS,
): Promise<Response> {
    try {
        return await fetch(url, {
            ...init,
            redirect: "manual",
            signal: init.signal ?? AbortSignal.timeout(timeoutMs),
        });
    } catch (cause) {
        throw new HTTPException(502, {
            message: `${action} failed: upstream request failed`,
            cause,
        });
    }
}

export async function readBoundedText(
    response: Response,
    maxBytes = MAX_CLOUDFLARE_ERROR_BODY_BYTES,
): Promise<string> {
    const body = response.body;
    if (!body) return "";
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let out = "";
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const remaining = maxBytes - total;
            const chunk =
                value.byteLength > remaining
                    ? value.subarray(0, remaining)
                    : value;
            out += decoder.decode(chunk, { stream: true });
            total += chunk.byteLength;
            if (total >= maxBytes) break;
        }
        out += decoder.decode();
        return out;
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export async function requireCloudflareSuccess(
    env: DispatchEnv,
    response: Response,
    action: string,
) {
    if (response.ok) return;
    // Cloudflare's v4 envelope names the reason, e.g. an agent that throws at
    // startup. A 400 is the owner's input; anything else is ours.
    const raw = await readBoundedText(
        response,
        MAX_CLOUDFLARE_ERROR_BODY_BYTES,
    ).catch(() => "");
    let body: { errors?: { message?: string }[] } | null = null;
    if (raw) {
        try {
            body = JSON.parse(raw) as { errors?: { message?: string }[] };
        } catch {
            body = null;
        }
    }
    const reason = body?.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join("; ")
        .replaceAll(env.CLOUDFLARE_ACCOUNT_ID, "<account>")
        .slice(0, 1000);
    throw new HTTPException(response.status === 400 ? 400 : 502, {
        message: reason
            ? `${action} failed: ${reason}`
            : `${action} failed (${response.status})`,
    });
}
