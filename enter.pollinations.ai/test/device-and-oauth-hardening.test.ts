import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("device.ts atomic state transitions & RFC 8628 client_id binding + oauth.ts constant-time PKCE", () => {
    const dev = readFileSync(
        new URL("../src/routes/device.ts", import.meta.url),
        "utf8",
    );
    const oauth = readFileSync(
        new URL("../src/routes/oauth.ts", import.meta.url),
        "utf8",
    );

    it("gates /approve and /deny updates on status='pending' with returning()", () => {
        const pendingGuards = dev.match(/eq\(schema\.deviceCode\.status,\s*"pending"\)/g) ?? [];
        expect(pendingGuards.length).toBeGreaterThanOrEqual(2);
        expect(dev).toContain("Device code is no longer pending");
    });

    it("requires client_id match whenever device.clientId is set and atomically consumes approved rows", () => {
        expect(dev).toContain("if (device.clientId && body.client_id !== device.clientId)");
        expect(dev).toContain('eq(schema.deviceCode.status, "approved")');
        expect(dev).toContain("if (consumed.length !== 1)");
    });

    it("compares PKCE challenge in constant time", () => {
        expect(oauth).toContain("diff |= a[i] ^ b[i]");
        expect(oauth).toContain("return diff === 0;");
    });
});
