import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunAnnouncement } from "./RunAnnouncement";

describe("Playground run announcements", () => {
    const idle = { busyLabel: null, error: null, hasResult: false };

    it("keeps a polite atomic announcement region mounted even before a run", () => {
        expect(renderToStaticMarkup(<RunAnnouncement {...idle} />)).toContain(
            'role="status" aria-atomic="true"',
        );
    });

    it("announces progress, the result, and errors without reading the result itself", () => {
        expect(
            renderToStaticMarkup(
                <RunAnnouncement {...idle} busyLabel="Transcribing…" />,
            ),
        ).toContain("Transcribing…");
        expect(
            renderToStaticMarkup(<RunAnnouncement {...idle} hasResult />),
        ).toContain("Result ready.");
        const failed = renderToStaticMarkup(
            <RunAnnouncement
                {...idle}
                error="Provider unavailable"
                hasResult
            />,
        );
        expect(failed).toContain("Provider unavailable");
        expect(failed).not.toContain("Result ready.");
    });
});
