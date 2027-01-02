import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectoryApp } from "../../data/publicStats";
import { AppCarousel, SpotlightCarousel } from "./AppCarousel";

const hooks = vi.hoisted(() => ({
    state: [] as unknown[],
    position: 0,
    refs: [] as { current: unknown }[],
    refPosition: 0,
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
    useRef: (initial: unknown) => {
        const index = hooks.refPosition++;
        hooks.refs[index] ??= { current: initial };
        return hooks.refs[index];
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
    hooks.refs = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("Featured Apps rotation", () => {
    it("keeps rotation stopped until explicitly resumed", () => {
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
        const control = (label: string) => {
            const actions = render().children.props.action.props.children;
            const button = actions.find(
                (action: { props: Record<string, unknown> }) =>
                    action.props["aria-label"] === label,
            );
            if (!button) throw new Error(`Missing ${label} control`);
            return button.props;
        };
        control("Pause featured apps").onClick();
        render();
        vi.advanceTimersByTime(11_000);
        expect(render().children.props.app.name).toBe("First");

        const outside = { currentTarget: { contains: () => false } };
        render().onMouseEnter();
        render().onMouseLeave();
        render().onFocusCapture();
        render().onBlurCapture(outside);
        render();
        vi.advanceTimersByTime(11_000);
        expect(render().children.props.app.name).toBe("First");

        control("Next featured app").onClick();
        expect(render().children.props.app.name).toBe("Second");
        vi.advanceTimersByTime(5_500);
        expect(render().children.props.app.name).toBe("Second");

        control("Resume featured apps").onClick();
        render();
        vi.advanceTimersByTime(5_500);
        expect(render().children.props.app.name).toBe("First");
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

describe("Apps rail auto-scroll", () => {
    const setup = () => {
        const requestAnimationFrame = vi.fn(() => 1);
        vi.stubGlobal("window", {
            matchMedia: () => ({ matches: false }),
            requestAnimationFrame,
            cancelAnimationFrame: () => {},
        });
        const render = () => {
            hooks.position = 0;
            hooks.refPosition = 0;
            const section = AppCarousel({ apps });
            const rail = section.props.children;
            rail.props.ref.current ??= {};
            return { section: section.props, rail: rail.props };
        };
        const pointer = (captured: boolean, clientX = 100) => ({
            pointerType: "mouse",
            button: 0,
            pointerId: 1,
            clientX,
            currentTarget: {
                scrollLeft: 0,
                setPointerCapture: () => {},
                hasPointerCapture: () => captured,
                releasePointerCapture: () => {},
            },
        });
        const resumed = () => {
            requestAnimationFrame.mockClear();
            render();
            return requestAnimationFrame.mock.calls.length > 0;
        };
        return { render, pointer, resumed };
    };

    it("resumes when a press leaves the rail before it becomes a drag", () => {
        const { render, pointer, resumed } = setup();
        render().rail.onPointerDown(pointer(false));
        render().section.onMouseLeave();
        render().rail.onPointerLeave?.(pointer(false));
        expect(resumed()).toBe(true);
    });

    it("stays paused while a captured drag is outside the rail", () => {
        const { render, pointer, resumed } = setup();
        render().rail.onPointerDown(pointer(false));
        render().rail.onPointerMove(pointer(false, 120));
        render().section.onMouseLeave();
        render().rail.onPointerLeave?.(pointer(true, 400));
        expect(resumed()).toBe(false);

        render().rail.onPointerUp(pointer(true, 400));
        expect(resumed()).toBe(true);
    });
});
