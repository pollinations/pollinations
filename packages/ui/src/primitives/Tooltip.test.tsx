import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTooltipPosition, Tooltip } from "./Tooltip.tsx";

// The test renderer has no DOM to portal into; render the popup in place.
vi.mock("react-dom", () => ({ createPortal: (node: ReactNode) => node }));

describe("Tooltip", () => {
    let renderer: ReactTestRenderer | undefined;

    afterEach(async () => {
        await act(async () => renderer?.unmount());
        renderer = undefined;
        vi.unstubAllGlobals();
    });

    it.each([
        { content: "Details", dialogClosesAfter: [0, 1] },
        // Nothing is on screen to close, so the dialog gets the first press.
        { content: null, dialogClosesAfter: [1, 2] },
    ])(
        "closes an open tooltip ($content) before the dialog on Escape",
        async ({ content, dialogClosesAfter }) => {
            // Only capture listeners on window run before the dialog's own
            // capture listener on document.
            const windowCapture = new EventTarget();
            const stubListener =
                (method: "addEventListener" | "removeEventListener") =>
                (
                    type: string,
                    listener: EventListener,
                    options?: boolean | AddEventListenerOptions,
                ) => {
                    if (options === true || Object(options).capture)
                        windowCapture[method](type, listener);
                };
            vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
            vi.stubGlobal("window", {
                addEventListener: stubListener("addEventListener"),
                removeEventListener: stubListener("removeEventListener"),
            });
            vi.stubGlobal(
                "document",
                Object.assign(new EventTarget(), { body: {} }),
            );
            const closeDialog = vi.fn();
            document.addEventListener("keydown", closeDialog, true);
            const pressEscape = () =>
                act(async () => {
                    const press = () =>
                        Object.assign(new Event("keydown"), { key: "Escape" });
                    const event = press();
                    windowCapture.dispatchEvent(event);
                    if (!event.cancelBubble) document.dispatchEvent(press());
                });

            await act(async () => {
                renderer = create(<Tooltip content={content}>Label</Tooltip>);
            });
            const trigger = () => renderer?.root.findByType("button").props;
            await act(async () => trigger()?.onMouseEnter());
            expect(Boolean(trigger()?.["aria-describedby"])).toBe(
                content !== null,
            );

            for (const closes of dialogClosesAfter) {
                await pressEscape();
                expect(trigger()?.["aria-describedby"]).toBeUndefined();
                expect(closeDialog).toHaveBeenCalledTimes(closes);
            }
        },
    );

    it("centres the measured popup and only shifts it at viewport edges", () => {
        const viewport = { width: 800, height: 600 };
        const popup = { width: 80, height: 24 };
        const trigger = { top: 100, bottom: 132, left: 400, width: 32 };
        expect(
            getTooltipPosition(trigger, popup, viewport, "center", true),
        ).toEqual({ top: 136, left: 376 });
        expect(
            getTooltipPosition(
                { ...trigger, left: 760 },
                popup,
                viewport,
                "start",
                true,
            ),
        ).toEqual({ top: 136, left: 708 });
        expect(
            getTooltipPosition(
                { ...trigger, left: 0 },
                popup,
                viewport,
                "center",
                true,
            ).left,
        ).toBe(12);
        expect(
            getTooltipPosition(
                { ...trigger, left: 0 },
                popup,
                viewport,
                "center",
                false,
            ).left,
        ).toBe(-24);
    });

    it("keeps a popup inside a card near its right and bottom edges", () => {
        const card = { left: 100, right: 500, top: 50, bottom: 300 };
        const position = getTooltipPosition(
            { top: 245, bottom: 265, left: 405, width: 56 },
            { width: 288, height: 72 },
            { width: 800, height: 600 },
            "start",
            true,
            card,
        );
        expect(position).toEqual({ left: 200, top: 169 });
    });

    it("flips above the trigger when the popup would extend below the viewport", () => {
        const trigger = { top: 550, bottom: 582, left: 100, width: 32 };
        const position = getTooltipPosition(
            trigger,
            { width: 100, height: 48 },
            { width: 800, height: 600 },
            "start",
            true,
        );
        expect(position).toEqual({ top: 498, left: 100 });
    });

    it("keeps span triggers non-interactive by default", () => {
        const markup = renderToStaticMarkup(
            <Tooltip triggerAs="span" content="Details">
                Label
            </Tooltip>,
        );

        expect(markup).toContain('role="tooltip"');
        expect(markup).not.toContain('role="button"');
        expect(markup).not.toContain('tabindex="0"');
        expect(markup).not.toContain("polli-control");
    });

    it("makes explicitly tap-enabled span triggers operable", () => {
        const markup = renderToStaticMarkup(
            <Tooltip triggerAs="span" content="Details" tapEnabled>
                Label
            </Tooltip>,
        );

        expect(markup).toContain('role="button"');
        expect(markup).toContain('tabindex="0"');
        expect(markup).toContain("polli-control");
    });

    it("gives button triggers the control class for touch tap sizing", () => {
        const markup = renderToStaticMarkup(
            <Tooltip triggerAs="button" content="Details">
                Button
            </Tooltip>,
        );

        expect(markup).toContain("polli-control");
    });
});
