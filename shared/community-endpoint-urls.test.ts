import { describe, expect, it } from "vitest";
import {
    isBlockedHostname,
    validateCommunityEndpointUrl,
} from "./community-endpoint-urls.ts";

describe("community endpoint private-host checks", () => {
    it("blocks loopback names with one or more trailing dots", () => {
        for (const hostname of [
            "localhost",
            "localhost.",
            "localhost..",
            "a.localhost.",
            "a.localhost..",
            "127.0.0.1",
            "10.0.0.1",
            "192.168.1.1",
            "[::1]",
        ]) {
            expect(isBlockedHostname(hostname), hostname).toBe(true);
        }
    });

    it("rejects an https endpoint with a doubled-dot loopback host", () => {
        expect(() =>
            validateCommunityEndpointUrl("https://localhost../v1"),
        ).toThrow(/private host/);
    });

    it("keeps a public endpoint accepted", () => {
        expect(validateCommunityEndpointUrl("https://example.com/v1")).toBe(
            "https://example.com/v1",
        );
    });
});
