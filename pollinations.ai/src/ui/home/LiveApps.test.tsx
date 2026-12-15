import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectoryApp } from "../../data/publicStats";
import { AppCarousel } from "../apps/AppCarousel";
import { LiveApps } from "./LiveApps";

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
            (next: unknown) => {
                hooks.state[index] =
                    typeof next === "function"
                        ? (next as (value: unknown) => unknown)(
                              hooks.state[index],
                          )
                        : next;
            },
        ];
    },
}));

vi.mock("@tanstack/react-router", () => ({ Link: "a" }));

const feeds = vi.hoisted(() => ({
    weekly: { data: [] as DirectoryApp[], loading: false, failed: false },
    newest: { data: [] as DirectoryApp[], loading: false, failed: false },
}));

vi.mock("../../data/publicStats", () => ({
    useWeeklyApps: () => feeds.weekly,
    useNewestApps: () => feeds.newest,
}));

type Element = { type: unknown; props: Record<string, unknown> };

const elements = (node: unknown): Element[] => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(elements);
    const element = node as Element;
    return [element, ...elements(element.props.children)];
};

const text = (node: unknown): string => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(text).join("");
    if (node && typeof node === "object") {
        return text((node as Element).props.children);
    }
    return "";
};

const tab = (root: Element, label: string) =>
    elements(root).find(
        (element) =>
            typeof element.type === "function" &&
            element.type.name === "TabButton" &&
            text(element.props.children) === label,
    ) as
        | (Element & { props: { active: boolean; onClick: () => void } })
        | undefined;

const app = {
    name: "Newest App",
    web_url: "https://newest.example",
    github_username: "owner",
    language: "en",
    approved_date: "2026-12-01",
} as DirectoryApp;

const render = () => {
    hooks.position = 0;
    return LiveApps() as Element | null;
};

beforeEach(() => {
    hooks.state = [];
    hooks.position = 0;
    feeds.weekly = { data: [], loading: false, failed: false };
    feeds.newest = { data: [], loading: false, failed: false };
});

describe("home community apps shelf", () => {
    it("shows Newest when the weekly feed loaded successfully but is empty", () => {
        feeds.newest = { data: [app], loading: false, failed: false };
        const root = render();
        expect(root).not.toBeNull();
        expect(tab(root as Element, "Newest")?.props.active).toBe(true);
        expect(tab(root as Element, "Most used this week")?.props.active).toBe(
            false,
        );
        const carousel = elements(root).find(
            (element) => element.type === AppCarousel,
        );
        expect(carousel?.props.apps).toEqual([app]);
    });

    it("keeps the weekly tab usable when weekly is empty", () => {
        feeds.newest = { data: [app], loading: false, failed: false };
        const initial = render() as Element;
        tab(initial, "Most used this week")?.props.onClick();
        const root = render() as Element;
        expect(tab(root, "Most used this week")?.props.active).toBe(true);
        expect(text(root)).toContain("No apps to show yet.");
        expect(
            elements(root).some((element) => element.type === AppCarousel),
        ).toBe(false);
    });

    it("shows the weekly error instead of treating a failed feed as empty", () => {
        feeds.weekly = { data: [], loading: false, failed: true };
        const root = render();
        expect(root).not.toBeNull();
        expect(tab(root as Element, "Most used this week")?.props.active).toBe(
            true,
        );
        expect(text(root)).toContain("Apps couldn’t be loaded right now.");
    });

    it("shows no error while waiting for the weekly feed", () => {
        feeds.weekly = { data: [], loading: true, failed: false };
        const root = render();
        expect(root).not.toBeNull();
        expect(tab(root as Element, "Most used this week")?.props.active).toBe(
            true,
        );
    });

    it("hides the shelf only when both feeds loaded with no apps", () => {
        expect(render()).toBeNull();
    });
});
