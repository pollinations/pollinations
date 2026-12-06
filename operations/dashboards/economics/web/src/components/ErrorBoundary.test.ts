import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

describe("ErrorBoundary.getDerivedStateFromError", () => {
    it("uses the message for Error instances", () => {
        expect(
            ErrorBoundary.getDerivedStateFromError(new Error("boom")),
        ).toEqual({ error: "boom" });
    });

    it("stringifies non-Error values", () => {
        expect(ErrorBoundary.getDerivedStateFromError("raw string")).toEqual({
            error: "raw string",
        });
    });
});

describe("ErrorBoundary rendering", () => {
    it("keeps showing the fallback for an Error thrown without a message", () => {
        // `new Error()` has an empty message, so the recorded text is falsy
        // even though a tab did crash.
        const boundary = new ErrorBoundary({ resetKey: "a", children: null });
        boundary.state = ErrorBoundary.getDerivedStateFromError(new Error());

        expect(
            renderToStaticMarkup(boundary.render() ?? createElement("i")),
        ).toContain("Tab failed to render");
    });
});
