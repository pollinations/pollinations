import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import {
    type DirectoryApp,
    useNewestApps,
    useWeeklyApps,
} from "../../data/publicStats";
import { LiveApps } from "./LiveApps";

vi.mock("@pollinations/ui", () => ({
    ArrowRightIcon: () => null,
    Button: ({ children, to }: { children: ReactNode; to: string }) => (
        <a href={to}>{children}</a>
    ),
    ClockIcon: () => null,
    ContentHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
    EmptyState: ({ children }: { children: ReactNode }) => <p>{children}</p>,
    ScrollArea: ({ children }: { children: ReactNode }) => (
        <div>{children}</div>
    ),
    Skeleton: () => <span>Loading</span>,
    TabButton: ({
        children,
        active,
    }: {
        children: ReactNode;
        active: boolean;
    }) => (
        <button type="button" aria-pressed={active}>
            {children}
        </button>
    ),
    TrendUpIcon: () => null,
}));

vi.mock("../../data/publicStats", () => ({
    useNewestApps: vi.fn(),
    useWeeklyApps: vi.fn(),
}));

vi.mock("../apps/AppCarousel", () => ({
    AppCarousel: ({ apps }: { apps: DirectoryApp[] }) => (
        <p>{apps.map((app) => app.name).join(", ")}</p>
    ),
}));

const empty = { data: [], loading: false, failed: false };

afterEach(() => vi.resetAllMocks());

test("keeps the shelf and shows newest apps when the weekly ranking is empty", () => {
    vi.mocked(useWeeklyApps).mockReturnValue(empty);
    vi.mocked(useNewestApps).mockReturnValue({
        ...empty,
        data: [{ name: "Fresh listing" } as DirectoryApp],
    });

    const html = renderToStaticMarkup(<LiveApps />);
    expect(html).toContain("Fresh listing");
    expect(html).toContain('aria-pressed="true">Newest');
    expect(html).toContain('href="/apps">See all apps');
});

test("keeps an empty successful shelf hidden when both lists have settled", () => {
    vi.mocked(useWeeklyApps).mockReturnValue(empty);
    vi.mocked(useNewestApps).mockReturnValue(empty);
    expect(renderToStaticMarkup(<LiveApps />)).toBe("");
});

test("still shows the ranking error if the weekly feed fails", () => {
    vi.mocked(useWeeklyApps).mockReturnValue({ ...empty, failed: true });
    vi.mocked(useNewestApps).mockReturnValue(empty);
    const html = renderToStaticMarkup(<LiveApps />);
    expect(html).toContain("Apps couldn’t be loaded right now.");
    expect(html).toContain('aria-pressed="true">Most used this week');
});
