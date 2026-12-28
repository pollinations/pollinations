import { beforeEach } from "vitest";
import "./mcp-proxy.base.ts";

// Miniflare's rate-limit windows align to the wall clock, so a 60-second
// bucket resets at the top of each minute. Start every test with room left in
// the current window so a test that fills a bucket does not cross that reset.
beforeEach(async () => {
    const remaining = 60_000 - (Date.now() % 60_000);
    if (remaining < 5_000) {
        await new Promise((resolve) => setTimeout(resolve, remaining + 50));
    }
});
