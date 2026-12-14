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
            expect(render().children[1].props.app.name).toBe("First");

            render()[releaseBoth](other);
            render();
            vi.advanceTimersByTime(5_500);
            expect(render().children[1].props.app.name).toBe("Second");
        },
    );

    it("lets a keyboard user move between featured apps", () => {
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
        const preventDefault = vi.fn();
        expect(render().tabIndex).toBe(0);
        expect(typeof render().onKeyDown).toBe("function");
        render().onKeyDown({ key: "ArrowRight", preventDefault });
        expect(preventDefault).toHaveBeenCalled();
        expect(render().children[1].props.app.name).toBe("Second");

        render().onKeyDown({
            key: "ArrowLeft",
            preventDefault: vi.fn(),
        });
        expect(render().children[1].props.app.name).toBe("First");
    });
});
