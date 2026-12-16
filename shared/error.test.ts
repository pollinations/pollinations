import { describe, expect, it } from "vitest";
import {
    ensureUpstreamOk,
    getDefaultErrorMessage,
    getErrorCode,
    KNOWN_ERROR_STATUS_CODES,
} from "./error.ts";

describe("ensureUpstreamOk error bodies", () => {
    it("bounds an oversized upstream error body", async () => {
        const error = await ensureUpstreamOk(
            new Response("x".repeat(70_000), { status: 502 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 502,
            responseBody: undefined,
        });
    });

    it("keeps a small upstream error body", async () => {
        const error = await ensureUpstreamOk(
            new Response("upstream detail", { status: 502 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 502,
            responseBody: "upstream detail",
        });
    });
});

describe("error status table", () => {
    it("maps every known status to a code and a message", () => {
        for (const status of KNOWN_ERROR_STATUS_CODES) {
            expect(getErrorCode(status)).not.toBe("UNKNOWN_ERROR");
            expect(getDefaultErrorMessage(status)).not.toBe("UNKNOWN_ERROR");
        }
    });
});
