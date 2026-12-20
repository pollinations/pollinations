import { Button, ContentHeader, cn } from "@pollinations/ui";
import polliUrl from "@pollinations/ui/brand/polli/polli.png";
import {
    createRootRoute,
    HeadContent,
    Outlet,
    useRouterState,
} from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import { StagingBar } from "../../../shared/staging-bar";
import { routeHead } from "../routeMeta";
import { Analytics } from "../ui/site/Analytics";
import { pageCardClassName } from "../ui/site/PageCard";
import { SiteFooter } from "../ui/site/SiteFooter";
import { SiteHeader } from "../ui/site/SiteHeader";
import { usePrefersReducedMotion } from "../ui/site/usePrefersReducedMotion";

export const Route = createRootRoute({
    head: () => routeHead(),
    component: RootLayout,
    notFoundComponent: NotFoundPage,
});

/**
 * Polli, the package's bee, keeps the lost visitor company: a still image,
 * tilted a little. On phones she sits above the copy, left, clear of the
 * floating menu pill.
 */
function NotFoundPage() {
    return (
        <section className="flex min-h-[28rem] flex-col justify-center gap-8 sm:flex-row sm:items-center sm:justify-between">
            <img
                src={polliUrl}
                alt=""
                aria-hidden="true"
                width={540}
                height={527}
                className="h-auto w-[7.5rem] -rotate-6 select-none max-sm:mt-10 sm:order-last sm:w-[13.75rem] sm:shrink-0"
            />
            <div className="flex flex-col gap-8">
                <ContentHeader
                    eyebrow="404"
                    title="That page flew away."
                    subtitle="The link may be outdated, or the page may have moved."
                    variant="page"
                />
                <div>
                    <Button as="a" href="/" intent="brand" size="lg">
                        Back to Pollinations
                    </Button>
                </div>
            </div>
        </section>
    );
}

/**
 * One sheet and one vertical beat for every route, owned here rather than
 * repeated per route.
 *
 * The gap lives on this flex column, so sections carry no spacing of their
 * own.
 *
 * The desktop nav sits on the desk, outside the card. On phones, only its menu
 * control floats over the sheet and takes no layout space. The chrome hides on
 * the way down and returns on the way up, so it rarely overlaps content unless
 * that was the gesture asking for it.
 *
 * Site chrome stays here rather than in @pollinations/ui: a marketing top bar
 * and enter's 240px dashboard rail are different information architectures.
 */
function RootLayout() {
    const mainRef = useRef<HTMLElement>(null);
    const pathname = useRouterState({
        select: (state) => (state.resolvedLocation ?? state.location).pathname,
    });
    const previousPath = useRef(pathname);
    const prefersReducedMotion = usePrefersReducedMotion();

    useLayoutEffect(() => {
        if (previousPath.current === pathname) return;
        previousPath.current = pathname;

        // A client-side navigation keeps focus on the header link that was
        // activated: a screen reader is never told that the page changed, and
        // reaching the new content means tabbing through the whole header.
        const page = mainRef.current;
        (page?.querySelector<HTMLElement>("h1[tabindex]") ?? page)?.focus({
            preventScroll: true,
        });

        if (prefersReducedMotion) return;

        // Animate the existing surface, never remount the outlet or delay navigation.
        const animation = mainRef.current?.animate(
            [{ opacity: 0.65 }, { opacity: 1 }],
            { duration: 180, easing: "ease-out" },
        );
        return () => animation?.cancel();
    }, [pathname, prefersReducedMotion]);

    return (
        <div className="flex min-h-dvh flex-col bg-app-bg font-body text-theme-text-base">
            <HeadContent />
            <Analytics />
            {/* First Tab stop on a fresh page load: route changes already
                move focus into <main>, this covers arriving here. */}
            <a
                href="#main-content"
                className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:rounded-full focus:bg-app-bg focus:px-4 focus:py-2 focus:font-body focus:text-theme-text-base focus:outline-2 focus:outline-theme-border"
            >
                Skip to content
            </a>
            <SiteHeader />
            <div className="site-shell site-page-shell flex flex-1 flex-col sm:mb-6 sm:pt-4 min-[700px]:pt-0">
                <main
                    id="main-content"
                    ref={mainRef}
                    tabIndex={-1}
                    className={cn(
                        "flex flex-1 flex-col outline-none",
                        pageCardClassName,
                    )}
                >
                    <Outlet />
                </main>
            </div>
            <SiteFooter />
            {import.meta.env.VITE_ISOLATED_STAGING === "1" && <StagingBar />}
        </div>
    );
}
