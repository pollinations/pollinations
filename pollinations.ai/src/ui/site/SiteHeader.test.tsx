import { beforeEach, describe, expect, it, vi } from "vitest";
import { SiteHeader } from "./SiteHeader";

const hooks = vi.hoisted(() => ({
    state: [] as unknown[],
    position: 0,
}));
vi.mock("react", async (importOriginal) => ({
    ...(await importOriginal<typeof import("react")>()),
    useState: (initial: unknown) => {
        const index = hooks.position++;
        if (!(index in hooks.state)) hooks.state[index] = initial;
        return [
            hooks.state[index],
            (next: unknown) => (hooks.state[index] = next),
        ];
    },
}));
vi.mock("@tanstack/react-router", () => ({
    Link: "a",
    useRouterState: () => "/apps",
}));
vi.mock("../../data/community", () => ({
    useDiscordPresence: () => ({ data: null }),
    useRepoStars: () => ({ data: null }),
}));
vi.mock("./useHideOnScroll", () => ({
    useHideOnScroll: () => true,
    useScrolled: () => true,
}));

const render = () => {
    hooks.position = 0;
    return SiteHeader();
};

beforeEach(() => {
    hooks.state = [];
});

describe("site navigation accessibility", () => {
    it("reveals a scroll-hidden header while focus stays inside it", () => {
        expect(render().props.className).toContain("-translate-y-full");
        expect(render().props.onFocusCapture).toBeTypeOf("function");
        render().props.onFocusCapture();
        expect(render().props.className).not.toContain("-translate-y-full");

        render().props.onBlurCapture({
            currentTarget: { contains: () => true },
            relatedTarget: {},
        });
        expect(render().props.className).not.toContain("-translate-y-full");

        render().props.onBlurCapture({
            currentTarget: { contains: () => false },
            relatedTarget: null,
        });
        expect(render().props.className).toContain("-translate-y-full");
    });
});
