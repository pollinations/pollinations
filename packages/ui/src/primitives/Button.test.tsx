import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { CopyButton } from "../compositions/CopyButton.tsx";
import { ExternalLinkButton } from "../compositions/ExternalLinkButton.tsx";
import { Button } from "./Button.tsx";
import { DialogFooter } from "./Dialog.tsx";

describe("Button appearances", () => {
    test("keeps the pill appearance by default", () => {
        const html = renderToStaticMarkup(<Button>Default</Button>);

        expect(html).toContain('type="button"');
        expect(html).toContain("polli:rounded-full");
        expect(html).not.toContain("polli:border-r-[3px]");
    });

    test("paints the surface intent as a white pill without the accent fill", () => {
        const html = renderToStaticMarkup(
            <Button intent="surface">Docs</Button>,
        );

        expect(html).toContain("polli:bg-surface-opaque");
        expect(html).not.toContain("polli:bg-theme-fill");
    });

    test("preserves an explicit submit type", () => {
        const html = renderToStaticMarkup(
            <Button type="submit">Submit</Button>,
        );

        expect(html).toContain('type="submit"');
    });

    test("applies the raised appearance to external CTAs", () => {
        const html = renderToStaticMarkup(
            <ExternalLinkButton href="https://example.com" appearance="raised">
                Open
            </ExternalLinkButton>,
        );

        expect(html).toContain("polli:rounded-xl");
        expect(html).toContain("polli:border-r-[3px]");
        expect(html).toContain("polli:border-theme-text-strong/20");
        expect(html).not.toContain("polli:border-brand-dark/20");
        expect(html).toContain('target="_blank"');
    });

    test("supports same-tab product navigation without an external icon", () => {
        const html = renderToStaticMarkup(
            <ExternalLinkButton
                href="https://enter.pollinations.ai"
                external={false}
            >
                Continue
            </ExternalLinkButton>,
        );

        expect(html).not.toContain('target="_blank"');
        expect(html).not.toContain("noopener noreferrer");
        expect(html).not.toContain("<svg");
    });

    test("preserves an explicit button appearance inside dialog footers", () => {
        const button = <Button appearance="pill">Save</Button>;
        const standalone = renderToStaticMarkup(button);
        const footer = renderToStaticMarkup(
            <DialogFooter>{button}</DialogFooter>,
        );
        expect(footer).toContain(standalone);
    });

    test("keeps primary footer actions pill-shaped and outlined", () => {
        const button = (
            <Button intent="commit" type="submit">
                Save changes
            </Button>
        );
        const standalone = renderToStaticMarkup(button);
        const footer = renderToStaticMarkup(
            <DialogFooter>{button}</DialogFooter>,
        );

        expect(footer).toContain(standalone);
        expect(standalone).toContain("polli:rounded-full");
        expect(standalone).toContain("polli-nectar");
        expect(standalone).toContain('type="submit"');
    });

    test("shows Polli in the icon slot of any loading button", () => {
        for (const intent of ["commit", "neutral", undefined] as const) {
            for (const icon of [<span key="i">i</span>, undefined]) {
                const busy = renderToStaticMarkup(
                    <Button intent={intent} icon={icon} loading>
                        Working
                    </Button>,
                );
                expect(busy).toContain("polli-bee");
                expect(busy).not.toContain("polli:animate-spin");
            }
        }
    });

    test("keeps a loading button focusable, undimmed and inert", () => {
        const element = Button({
            intent: "commit",
            loading: true,
            disabled: true,
            onClick: vi.fn(),
            children: "Saving",
        });
        const props = element.props as {
            "aria-busy"?: boolean;
            "aria-disabled"?: boolean;
            className: string;
            disabled?: boolean;
            onClick: (event: {
                preventDefault: () => void;
                stopPropagation: () => void;
            }) => void;
        };
        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        props.onClick(event);

        expect(props.disabled).toBe(false);
        expect(props["aria-busy"]).toBe(true);
        expect(props["aria-disabled"]).toBe(true);
        expect(props.className).not.toContain("polli:opacity-50");
        expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test("keeps a loading link focusable but impossible to follow", () => {
        const element = Button({
            as: "a",
            href: "/next",
            loading: true,
            children: "Opening",
        });
        const props = element.props as {
            "aria-busy"?: boolean;
            "aria-disabled"?: boolean;
            href?: string;
            role?: string;
            tabIndex?: number;
            onClick: (event: {
                preventDefault: () => void;
                stopPropagation: () => void;
            }) => void;
        };
        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        props.onClick(event);

        // No href, so middle-click cannot open it; still a focusable link.
        expect(props.href).toBeUndefined();
        expect(props.role).toBe("link");
        expect(props.tabIndex).toBe(0);
        expect(props["aria-busy"]).toBe(true);
        expect(props["aria-disabled"]).toBe(true);
        expect(event.preventDefault).toHaveBeenCalledOnce();
    });

    test("rejects raw busy and disabled ARIA props at compile time", () => {
        // TypeScript skips unknown hyphenated JSX attributes, so these only
        // fail because Button declares them as `never`.
        const busy = (
            // @ts-expect-error use `loading`
            <Button aria-busy>Saving</Button>
        );
        const unavailable = (
            // @ts-expect-error use `disabled` or `loading`
            <Button aria-disabled>Saving</Button>
        );
        // Wrappers that pass props through to Button reject them too.
        const link = (
            // @ts-expect-error use `disabled` or `loading`
            <ExternalLinkButton href="/next" aria-disabled>
                Next
            </ExternalLinkButton>
        );
        const copy = (
            // @ts-expect-error CopyButton manages its own state
            <CopyButton variant="button" value="x" aria-busy>
                Copy
            </CopyButton>
        );
        expect(busy).toBeTruthy();
        expect(unavailable).toBeTruthy();
        expect(link).toBeTruthy();
        expect(copy).toBeTruthy();
    });

    test("dims a button that is unavailable", () => {
        const markup = renderToStaticMarkup(
            <Button intent="commit" disabled>
                Redeem
            </Button>,
        );
        expect(markup).toContain('disabled=""');
        expect(markup).toContain("polli:opacity-50");
        expect(markup).not.toContain("aria-busy");
    });

    test("shows a done action with a pollen puff and keeps it undimmed", () => {
        const done = renderToStaticMarkup(
            <Button intent="commit" done disabled>
                Create
            </Button>,
        );
        expect(done).toContain('data-done="true"');
        expect(done).toContain("polli-burst");
        expect(done).not.toContain("polli:opacity-50");

        // The check shows even when the button has no icon of its own.
        const noIcon = renderToStaticMarkup(
            <Button intent="commit" done disabled>
                Paid
            </Button>,
        );
        expect(noIcon).toContain("<svg");

        const idle = renderToStaticMarkup(
            <Button intent="commit">Create</Button>,
        );
        expect(idle).not.toContain("data-done");
        expect(idle).not.toContain("polli-burst");
    });

    test("makes disabled polymorphic links inert", () => {
        const element = Button({
            as: "a",
            href: "/unavailable",
            disabled: true,
            children: "Unavailable",
        });
        const props = element.props as {
            "aria-disabled": boolean;
            href?: string;
            onClick: (event: {
                preventDefault: () => void;
                stopPropagation: () => void;
            }) => void;
            tabIndex: number;
        };
        const event = {
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        props.onClick(event);

        expect(props["aria-disabled"]).toBe(true);
        expect(props.tabIndex).toBe(-1);
        expect(props.href).toBeUndefined();
        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(event.stopPropagation).toHaveBeenCalledOnce();
    });
});
