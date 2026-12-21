import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectoryApp } from "../../data/publicStats";
import { SpotlightCarousel } from "./AppCarousel";

const hooks = vi.hoisted(() => ({
    state: [] as unknown[],
    position: 0,
    cleanup: undefined as (() => void) | undefined,
}));

vi.mock("react", async (importOriginal) => ({
    ...(await importOriginal<typeof import("react")>()),
    useState: (initial: unknown) => {
        const index = hooks.position++;
        if (!(index in hooks.state)) hooks.state[index] = initial;
        return [
            hooks.state[index],
            (next: unknown) => {
                hooks.state[index] =
                    typeof next === "function"
                        ? next(hooks.state[index])
                        : next;
            },
        ];
    },
    useEffect: (effect: () => (() => void) | undefined) => {
        hooks.cleanup?.();
        hooks.cleanup = effect();
    },
}));

const apps = [{ name: "First" }, { name: "Second" }] as DirectoryApp[];

afterEach(() => {
    hooks.cleanup?.();
    hooks.cleanup = undefined;
    hooks.state = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("Featured Apps rotation", () => {
    it("announces the current position only while the carousel has focus", () => {
        vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
        const render = () => {
            hooks.position = 0;
            const carousel = SpotlightCarousel({ apps });
            if (!carousel) throw new Error("Expected featured apps");
            return carousel.props;
        };
        const controls = () => render().children.props.action;
        const markup = () => renderToStaticMarkup(controls());
        expect(markup()).toContain('aria-live="off"');
        render().onFocusCapture();
        controls().props.children[1].props.onClick();
        const status = markup();
        expect(status).toContain('aria-live="polite"');
        expect(status).toContain("2 of 2");
        expect(status).toContain("Second");
        render().onBlurCapture({ currentTarget: { contains: () => false } });
        expect(markup()).toContain('aria-live="off"');
    });

    it.each([
        [
            "focus, then hover/leave",
            "onFocusCapture",
            "onMouseEnter",
            "onMouseLeave",
            "onBlurCapture",
        ],
        [
            "hover, then focus/blur",
            "onMouseEnter",
            "onFocusCapture",
            "onBlurCapture",
            "onMouseLeave",
        ],
    ])(
        "stays paused on %s until both end",
        (_label, first, second, releaseOne, releaseBoth) => {
            vi.useFakeTimers();
            vi.stubGlobal("window", {
                matchMedia: () => ({ matches: false }),
                setInterval: globalThis.setInterval,
                clearInterval: globalThis.clearInterval,
            });

            const render = () => {
                hooks.position = 0;
                const carousel = SpotlightCarousel({ apps });
                if (!carousel) throw new Error("Expected featured apps");
                return carousel.props;
            };
            const other = { currentTarget: { contains: () => false } };
            render()[first](other);
            render()[second](other);
            render()[releaseOne](other);
            render();
            vi.advanceTimersByTime(5_500);
            expect(render().children.props.app.name).toBe("First");

            render()[releaseBoth](other);
            render();
            vi.advanceTimersByTime(5_500);
            expect(render().children.props.app.name).toBe("Second");
        },
    );
});
