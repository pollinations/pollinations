import { Container } from "@cloudflare/containers";

export class Zonos extends Container {
    defaultPort = 1920;
    enableInternet = false;
    sleepAfter = "5m";
    starting;

    // SIGTERM left the benchmark instance running past the idle deadline.
    async onActivityExpired() {
        await this.destroy();
    }

    async fetch(request) {
        // Share one cold start. Rapid startup polling hit placement rate limits.
        if (!this.ctx.container.running && !this.starting) {
            this.starting = this.startAndWaitForPorts(this.defaultPort, {
                instanceGetTimeoutMS: 30000,
                portReadyTimeoutMS: 60000,
                waitInterval: 1200,
            }).finally(() => {
                this.starting = undefined;
            });
        }
        await this.starting;
        return this.containerFetch(request, this.defaultPort);
    }
}

export default {
    async fetch(request, env) {
        if (
            request.method !== "POST" ||
            new URL(request.url).pathname !== "/speech"
        ) {
            return new Response(null, { status: 404 });
        }
        try {
            return await env.ZONOS.getByName("speech").fetch(request);
        } catch {
            // Let Gen's standard fallback handle placement and connection failures.
            return new Response("Speech runtime unavailable", { status: 503 });
        }
    },
};
