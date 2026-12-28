import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
    EditableCombobox,
    EditableComboboxToken,
} from "./EditableCombobox.tsx";

describe("EditableComboboxToken", () => {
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

it.each([
    ["editable", {}, true],
    ["disabled", { disabled: true }, false],
    ["read-only", { readOnly: true }, false],
])(
    "offers to clear a search only when it is editable: %s",
    (_, props, clears) => {
        const markup = renderToStaticMarkup(
            <EditableCombobox
                search
                value="flux"
                options={[]}
                onChange={() => {}}
                {...props}
            />,
        );
        expect(markup.includes('aria-label="Clear search"')).toBe(clears);
    },
);
