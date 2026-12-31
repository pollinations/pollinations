declare const caches: { default: Cache };

const seconds = 30;

// Staging only. Scope the rule to POST /v1/chat/completions. Never cache the
// original refusal, which can include a balance and a key-specific link.
export async function checkWallet(
    request: Request,
    forward: (request: Request) => Promise<Response>,
) {
    const bearer = request.headers
        .get("authorization")
        ?.match(/^Bearer\s+(\S+)\s*$/i);
    const key =
        bearer?.[1] ??
        request.headers.get("x-api-key") ??
        new URL(request.url).searchParams.get("key");
    if (!key?.startsWith("sk_")) return forward(request);

    let marker: URL;
    try {
        const digest = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(key),
        );
        const id = Array.from(new Uint8Array(digest), (b) =>
            b.toString(16).padStart(2, "0"),
        ).join("");
        marker = new URL(`/__empty_wallet/${id}`, request.url);
        const hit = await caches.default.match(marker);
        if (hit) {
            const remaining = Math.ceil(
                (Number(await hit.text()) - Date.now()) / 1000,
            );
            if (remaining > 0 && remaining <= seconds) {
                return Response.json(
                    {
                        error: {
                            code: "INSUFFICIENT_BALANCE",
                            message: `Wallet was empty. Retry in ${remaining}s.`,
                        },
                    },
                    {
                        status: 402,
                        headers: {
                            "Cache-Control": "private, no-store",
                            "Retry-After": String(remaining),
                            "Access-Control-Allow-Origin": "*",
                            "Access-Control-Expose-Headers": "Retry-After",
                        },
                    },
                );
            }
        }
    } catch {
        return forward(request);
    }

    const response = await forward(request);
    // Retry-After alone also covers paid-only models with Quest credit left.
    if (
        response.headers.get("X-Pollinations-Empty-Wallet") === "1" &&
        (response.status === 402 ||
            (response.status === 200 &&
                response.headers.get("X-Pollinations-Notice") ===
                    "INSUFFICIENT_BALANCE"))
    ) {
        const expiry = Date.now() + seconds * 1000;
        const value = new Response(String(expiry), {
            headers: { "Cache-Control": `max-age=${seconds}` },
        });
        await caches.default.put(marker, value).catch(() => {});
        const headers = new Headers(response.headers);
        headers.delete("X-Pollinations-Empty-Wallet");
        headers.set("Retry-After", String(seconds));
        return new Response(response.body, {
            status: response.status,
            headers,
        });
    }
    return response;
}

export default {
    fetch(request: Request) {
        if (
            request.method !== "POST" ||
            new URL(request.url).pathname !== "/v1/chat/completions"
        )
            return fetch(request);
        return checkWallet(request, (req) => fetch(req));
    },
};
