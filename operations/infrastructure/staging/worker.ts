import { STAGING_WORKERS } from "../../../shared/public-urls";

type Service = { fetch(request: Request): Promise<Response> };

export default {
    async fetch(request: Request, env: { WEBSITE: Service }) {
        const url = new URL(request.url);
        const headers = { "X-Robots-Tag": "noindex, nofollow" };
        const missing = () => new Response(null, { status: 404, headers });
        if (request.method !== "GET" && request.method !== "HEAD")
            return missing();

        const site = url.origin === "https://pollinations.dev";
        const media = url.origin === STAGING_WORKERS.media;
        if (!site && !media) return missing();
        // Keep both forms of existing image links. Only Enter receives its cookie.
        if (media || url.pathname.startsWith("/media/")) {
            const id = url.pathname.slice(media ? 1 : "/media/".length);
            if (!/^[a-f0-9]{64}$/.test(id)) return missing();
            return new Response(null, {
                status: 302,
                headers: {
                    ...headers,
                    Location: `${STAGING_WORKERS.enter}/api/account/media/${id}`,
                    "Cache-Control": "private, no-store",
                },
            });
        }
        if (/^\/(auth|api|_gate|media)(\/|$)/.test(url.pathname))
            return missing();
        if (url.pathname === "/robots.txt")
            return new Response("User-agent: *\nAllow: /\n", { headers });
        const asset = await env.WEBSITE.fetch(
            new Request(url, { method: request.method }),
        );
        const response = new Response(asset.body, asset);
        response.headers.set("X-Robots-Tag", headers["X-Robots-Tag"]);
        response.headers.delete("Access-Control-Allow-Origin");
        return response;
    },
};
