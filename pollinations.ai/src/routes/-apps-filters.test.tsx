import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppSearchInput, hasActiveAppFilters } from "./apps";

describe("hasActiveAppFilters", () => {
    it("is false when no category, platform, Pollinations Pay, or query filter is set", () => {
        expect(
            hasActiveAppFilters({
                category: undefined,
                platform: [],
                pollenPay: undefined,
                q: "",
            }),
        ).toBe(false);
        expect(
            hasActiveAppFilters({
                category: undefined,
                platform: [],
                pollenPay: undefined,
                q: "   ",
            }),
        ).toBe(false);
    });

    it("is true when any filter axis is active", () => {
        expect(
            hasActiveAppFilters({
                category: "games",
                platform: [],
                pollenPay: undefined,
                q: "",
            }),
        ).toBe(true);
        expect(
            hasActiveAppFilters({
                category: undefined,
                platform: ["web"],
                pollenPay: undefined,
                q: "",
            }),
        ).toBe(true);
        expect(
            hasActiveAppFilters({
                category: undefined,
                platform: [],
                pollenPay: false,
                q: "",
            }),
        ).toBe(true);
        expect(
            hasActiveAppFilters({
                category: undefined,
                platform: [],
                pollenPay: undefined,
                q: "music",
            }),
        ).toBe(true);
    });
});

describe("AppSearchInput filter tokens", () => {
    it("renders accessible change and remove buttons for active platform and Pollinations Pay filters", () => {
        const markup = renderToStaticMarkup(
            <AppSearchInput
                query=""
                platforms={["web", "cli"]}
                pollenPay={true}
                onQueryChange={() => {}}
                onPlatformsChange={() => {}}
                onPollenPayChange={() => {}}
            />,
        );

        expect(markup).toContain('aria-label="Change Platform filter: Web"');
        expect(markup).toContain('aria-label="Remove Platform filter: Web"');
        expect(markup).toContain('aria-label="Change Platform filter: CLI"');
        expect(markup).toContain('aria-label="Remove Platform filter: CLI"');
        expect(markup).toContain(
            'aria-label="Change Pollinations Pay filter: Yes"',
        );
        expect(markup).toContain(
            'aria-label="Remove Pollinations Pay filter: Yes"',
        );
    });

    it("omits remove buttons when no structured filter tokens are active", () => {
        const markup = renderToStaticMarkup(
            <AppSearchInput
                query=""
                platforms={[]}
                pollenPay={undefined}
                onQueryChange={() => {}}
                onPlatformsChange={() => {}}
                onPollenPayChange={() => {}}
            />,
        );

        expect(markup).not.toContain("Remove Platform filter");
        expect(markup).not.toContain("Remove Pollinations Pay filter");
    });
});
