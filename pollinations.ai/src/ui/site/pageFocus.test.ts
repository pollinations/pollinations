import { describe, expect, it, vi } from "vitest";
import { focusPageStart } from "./pageFocus";

const pageWith = (heading: { focus: () => void } | null) =>
    ({ querySelector: () => heading }) as unknown as HTMLElement;

describe("focus after a client-side navigation", () => {
    it("moves focus to the new page's heading", () => {
        const heading = { focus: vi.fn() };

        focusPageStart(pageWith(heading));

        expect(heading.focus).toHaveBeenCalledWith({ preventScroll: true });
    });

    it("falls back to the page container when a route renders no heading", () => {
        const page = { focus: vi.fn(), querySelector: () => null };

        focusPageStart(page as unknown as HTMLElement);

        expect(page.focus).toHaveBeenCalledWith({ preventScroll: true });
    });

    it("does nothing before the layout has a page element", () => {
        expect(() => focusPageStart(null)).not.toThrow();
    });
});
