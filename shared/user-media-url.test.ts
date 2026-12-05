import { describe, expect, it } from "vitest";
import { validateUserMediaUrl } from "./user-media-url.ts";

describe("validateUserMediaUrl", () => {
    it("blocks loopback names even with a trailing dot", () => {
        for (const value of [
            "http://localhost./",
            "https://localhost./path",
            "http://a.localhost./",
            "https://foo.LOCALHOST./",
        ]) {
            expect(validateUserMediaUrl(value), value).toMatchObject({
                ok: false,
                reason: "private",
            });
        }
    });

    it("still accepts a public hostname", () => {
        expect(
            validateUserMediaUrl("https://example.com/media.png"),
        ).toMatchObject({
            ok: true,
        });
    });
});
