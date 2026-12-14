import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route } from "./apps";

const hooks = vi.hoisted(() => ({
    shown: undefined as number | undefined,
    refs: [] as { current: unknown }[],
    refIndex: 0,
    layout: undefined as (() => void) | undefined,
}));

vi.mock("react", async (importOriginal) => ({
    ...(await importOriginal<typeof import("react")>()),
    useMemo: (factory: () => unknown) => factory(),
    useState: (initial: number) => [
        hooks.shown ?? initial,
        (updater: (value: number) => number) => {
            hooks.shown = updater(hooks.shown ?? initial);
        },
    ],
    useRef: (initial: unknown) =>
        (hooks.refs[hooks.refIndex++] ??= { current: initial }),
    useLayoutEffect: (effect: () => void) => {
        hooks.layout = effect;
    },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@tanstack/react-router")>()),
    createFileRoute: () => (options: unknown) => ({
        useSearch: () => ({}),
        options,
    }),
    useNavigate: () => vi.fn(),
    lazyRouteComponent: (load: () => Promise<unknown>, exportName: string) => ({
        load,
        exportName,
    }),
}));

vi.mock("../data/publicStats", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../data/publicStats")>()),
    useAppDirectory: () => ({
        data: Array.from({ length: 38 }, (_, index) => ({
            name: `App ${String(index).padStart(2, "0")}`,
            web_url: `https://example.test/${index}`,
        })),
        loading: false,
        failed: false,
    }),
    useWeeklyApps: () => ({ data: [], loading: false }),
}));

class AppRowElement {
    focus = vi.fn();
}

type PageProps = {
    children?: ReactNode;
    onClick?: (event: { detail: number }) => void;
    ref?: { current: unknown };
};

function descendants(node: ReactNode): PageProps[] {
    return Children.toArray(node).flatMap((child) =>
        isValidElement<PageProps>(child)
            ? [child.props, ...descendants(child.props.children)]
            : [],
    );
}

// The website Vite config lazy-splits route components. Resolve that
// component without adding a named export to the production route.
type TestRouteComponent =
    | (() => ReactNode)
    | {
          load: () => Promise<Record<string, () => ReactNode>>;
          exportName: string;
      };
const component = Route.options.component as TestRouteComponent;
const renderApps =
    typeof component === "function"
        ? component
        : (await component.load())[component.exportName];

function renderDirectory() {
    hooks.refIndex = 0;
    const props = descendants(renderApps());
    const rowRef = props.find((element) => element.ref)?.ref;
    const count = hooks.shown ?? 18;
    const rows = Array.from(
        { length: Math.min(38, count) },
        () => new AppRowElement(),
    );
    if (rowRef) rowRef.current = { children: rows };
    hooks.layout?.();
    return {
        rows,
        showMore: props.find((element) => element.children === "Show more")
            ?.onClick,
    };
}

afterEach(() => {
    hooks.shown = undefined;
    hooks.refs = [];
    hooks.layout = undefined;
    vi.unstubAllGlobals();
});

describe("app directory paging", () => {
    it("focuses the first appended app on keyboard paging, even on the final batch", () => {
        vi.stubGlobal("HTMLElement", AppRowElement);
        const first = renderDirectory();
        expect(first.rows).toHaveLength(18);
        first.showMore?.({ detail: 0 });

        const second = renderDirectory();
        expect(second.rows).toHaveLength(36);
        expect(second.rows[18].focus).toHaveBeenCalledOnce();
        second.showMore?.({ detail: 0 });

        const third = renderDirectory();
        expect(third.rows).toHaveLength(38);
        expect(third.rows[36].focus).toHaveBeenCalledOnce();
        expect(third.showMore).toBeUndefined();

        const rerender = renderDirectory();
        expect(rerender.rows.every((row) => !row.focus.mock.calls.length)).toBe(
            true,
        );
    });

    it("appends results without moving focus for pointer clicks", () => {
        vi.stubGlobal("HTMLElement", AppRowElement);
        renderDirectory().showMore?.({ detail: 1 });
        const second = renderDirectory();
        expect(second.rows).toHaveLength(36);
        expect(second.rows.every((row) => !row.focus.mock.calls.length)).toBe(
            true,
        );
    });
});
