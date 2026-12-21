import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EditableComboboxToken } from "./EditableCombobox.tsx";

describe("EditableComboboxToken", () => {
    it("exposes edit and remove as separate buttons for removable filters", () => {
        const markup = renderToStaticMarkup(
            <EditableComboboxToken
                label="Access"
                value="quest"
                aria-label="Change Access filter: quest"
                onRemove={() => {}}
            />,
        );
        expect(markup).toContain('aria-label="Change Access filter: quest"');
        expect(markup).toContain('aria-label="Remove Access filter: quest"');
        expect(markup).toContain("</button><button");
    });

    it("renders an accessible interactive filter token", () => {
        const markup = renderToStaticMarkup(
            <EditableComboboxToken
                label="Source"
                value="official"
                aria-label="Change Source filter: official"
                highlighted
            />,
        );

        expect(markup).toContain("<button");
        expect(markup).toContain('type="button"');
        expect(markup).toContain('aria-label="Change Source filter: official"');
        expect(markup).toContain("Source:");
        expect(markup).toContain("official");
        expect(markup).toContain('data-highlighted=""');
    });
});
