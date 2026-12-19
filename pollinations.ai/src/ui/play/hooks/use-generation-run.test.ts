import { afterEach, describe, expect, it, vi } from "vitest";
import {
    connectionDropped,
    mediaResult,
    runErrorMessage,
} from "./use-generation-run";

afterEach(() => vi.restoreAllMocks());

describe("connectionDropped", () => {
    it("recognises each browser's dropped-connection message", () => {
        for (const message of [
            "Failed to fetch",
            "Load failed",
            "NetworkError when attempting to fetch resource.",
            "network error",
        ])
            expect(connectionDropped(new TypeError(message))).toBe(true);
    });

    it("never resends an answer the API actually gave", () => {
        expect(connectionDropped(new Error("Failed to fetch"))).toBe(false);
        expect(connectionDropped(new TypeError("Invalid URL"))).toBe(false);
        expect(connectionDropped("Failed to fetch")).toBe(false);
        expect(connectionDropped(null)).toBe(false);
    });
});

describe("runErrorMessage", () => {
    it("offers the same seed again only when one was sent", () => {
        const dropped = new TypeError("Failed to fetch");
        expect(runErrorMessage(dropped, true)).toContain("reuse the same seed");
        expect(runErrorMessage(dropped, false)).toContain(
            "Check your connection",
        );
    });

    it("shows the API's own message, else a plain fallback", () => {
        expect(runErrorMessage(new Error("Model is busy"), false)).toBe(
            "Model is busy",
        );
        expect(runErrorMessage(undefined, false)).toBe(
            "Something went wrong. Please try again.",
        );
    });
});

describe("mediaResult", () => {
    it("names the download after the returned media type", () => {
        vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:result");
        const buffer = new ArrayBuffer(1);
        expect(
            mediaResult("audio", { buffer, contentType: "audio/mpeg" }),
        ).toMatchObject({
            type: "audio",
            url: "blob:result",
            filename: "pollinations-playground.mp3",
        });
        expect(
            mediaResult("video", {
                buffer,
                contentType: "video/quicktime; codecs=avc1",
            }).filename,
        ).toBe("pollinations-playground.mov");
        expect(
            mediaResult("video", { buffer, contentType: "video/mp4" }).filename,
        ).toBe("pollinations-playground.mp4");
    });
});
