import { expect, test } from "vitest";
import paused, { PAUSED } from "../src/paused.js";

test("the paused Worker answers every request with a 503 and the way to gen", async () => {
    for (const request of [
        new Request("https://text.pollinations.ai/hello"),
        new Request("https://text.myceli.ai/openai", { method: "POST" }),
    ]) {
        const response = await paused.fetch(request);
        expect(response.status).toBe(503);
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(await response.text()).toBe(PAUSED);
    }
});
