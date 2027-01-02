import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InfoTip } from "./InfoTip.tsx";

describe("InfoTip", () => {
    it("gives the badge a 24px hit area around the 16px visual", () => {
        const html = renderToStaticMarkup(<InfoTip text="Details" />);

        expect(html).toContain('aria-label="More info"');
        expect(html).toContain("polli:h-4 polli:w-4");
        expect(html).toContain("polli:before:absolute polli:before:-inset-1");
        expect(html).toContain("polli:before:content-");
        expect(html).toContain("polli-control");
    });
});
