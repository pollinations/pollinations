import type { IconButtonProps } from "@pollinations/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppSearchInput } from "./apps";

describe("app directory filters", () => {
    it("provides an independent removal button for each active platform and Pay filter", () => {
        const html = renderToStaticMarkup(
            <AppSearchInput
                query="generator"
                platforms={["web", "ios"]}
                pollenPay={false}
                onQueryChange={vi.fn()}
                onPlatformsChange={vi.fn()}
                onPollenPayChange={vi.fn()}
            />,
        );
        expect(html).toContain('aria-label="Remove Platform filter: Web"');
        expect(html).toContain('aria-label="Remove Platform filter: iOS"');
        expect(html).toContain(
            'aria-label="Remove Pollinations Pay filter: No"',
        );
        expect(html).toContain('aria-label="Change Platform filter: Web"');
        expect(html).toContain(
            'aria-label="Change Pollinations Pay filter: No"',
        );
    });
});

const removals = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@pollinations/ui", async (importOriginal) => {
    const ui = await importOriginal<typeof import("@pollinations/ui")>();
    return {
        ...ui,
        IconButton(props: IconButtonProps) {
            const label = props["aria-label"];
            const click = props.onClick;
            if (label?.startsWith("Remove ") && click) {
                removals.set(label, () =>
                    click({} as Parameters<typeof click>[0]),
                );
            }
            return <ui.IconButton {...props} />;
        },
    };
});

it("clears the chosen filter without touching the typed search or other filters", () => {
    const onQueryChange = vi.fn();
    const onPlatformsChange = vi.fn();
    const onPollenPayChange = vi.fn();
    removals.clear();
    renderToStaticMarkup(
        <AppSearchInput
            query="generator"
            platforms={["web", "ios"]}
            pollenPay={false}
            onQueryChange={onQueryChange}
            onPlatformsChange={onPlatformsChange}
            onPollenPayChange={onPollenPayChange}
        />,
    );

    const removeWeb = removals.get("Remove Platform filter: Web");
    const removePay = removals.get("Remove Pollinations Pay filter: No");
    expect(removeWeb).toBeDefined();
    expect(removePay).toBeDefined();
    removeWeb?.();
    expect(onPlatformsChange).toHaveBeenCalledExactlyOnceWith(["ios"]);
    expect(onPollenPayChange).not.toHaveBeenCalled();
    removePay?.();
    expect(onPollenPayChange).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(onPlatformsChange).toHaveBeenCalledTimes(1);
    expect(onQueryChange).not.toHaveBeenCalled();
});
