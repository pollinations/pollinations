import { describe, expect, it } from "vitest";
import { realtimeUrl } from "./realtime.js";

describe("realtimeUrl base URL slashes", () => {
    it("removes every trailing slash from a proxy prefix", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "https://proxy.example.com/api///",
            }),
        );
        expect(url.pathname).toBe("/api/v1/realtime");
    });

    it("removes a trailing slash from the host root", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "https://proxy.example.com/",
            }),
        );
        expect(url.pathname).toBe("/v1/realtime");
    });
});
