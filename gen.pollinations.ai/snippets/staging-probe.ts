import { checkWallet } from "./empty-wallet.ts";

// Only fixed, credential-free staging requests. Ignore client headers/body.
export default {
    async fetch(input: Request) {
        const url = new URL(input.url);
        if (
            url.hostname !== "gen.pollinations.dev" ||
            url.pathname !== "/__wallet_probe/v1/chat/completions"
        )
            return new Response(null, { status: 404 });
        const slot = url.searchParams.get("slot");
        if (!slot || !/^[a-d]$/.test(slot))
            return new Response(null, { status: 400 });
        const request = new Request(input.url, {
            method: "POST",
            headers: { "x-api-key": `sk_synthetic_probe_${slot}` },
        });
        let upstream = "skipped";
        const response = await checkWallet(request, async () => {
            const gen = await fetch("https://gen.pollinations.dev/models", {
                redirect: "manual",
            });
            upstream =
                String(gen.status) +
                (gen.headers.has("x-request-id") ? "-gen" : "");
            await gen.body?.cancel();
            if (!gen.ok) return new Response(null, { status: 502 });
            const scenario = url.searchParams.get("case");
            if (scenario === "funded") return new Response("funded");
            const headers = new Headers({ "Retry-After": "60" });
            if (scenario === "empty" || scenario === "notice")
                headers.set("X-Pollinations-Empty-Wallet", "1");
            if (scenario === "notice")
                headers.set("X-Pollinations-Notice", "INSUFFICIENT_BALANCE");
            return new Response("fixture", {
                status: scenario === "notice" ? 200 : 402,
                headers,
            });
        });
        const headers = new Headers(response.headers);
        headers.set("x-probe-upstream", upstream);
        headers.set("cache-control", "no-store");
        return new Response(response.body, {
            status: response.status,
            headers,
        });
    },
};
