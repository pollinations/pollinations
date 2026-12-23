import {
    BeakerIcon,
    BookIcon,
    BotIcon,
    BrandMark,
    Button,
    ChevronIcon,
    ColorModeToggle,
    CopyButton,
    CopyStateIcon,
    cn,
    InlineLink,
    McpIcon,
    MenuIcon,
    NavItem,
    RocketIcon,
    ScrollArea,
    Skeleton,
    TerminalIcon,
    useScrollLock,
    WalletIcon,
} from "@pollinations/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import type {
    ComponentType,
    CSSProperties,
    FC,
    PropsWithChildren,
    ReactNode,
    RefObject,
} from "react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { config, genDocsUrl } from "../../config.ts";
import { pageMeta } from "../../page-meta.ts";
import { ProfileAvatar } from "../account/profile-avatar.tsx";
import {
    DASHBOARD_NAV_ITEMS,
    type DashboardNavGroup,
    type DashboardPage,
    type DashboardPath,
    navItemFor,
} from "./dashboard-theme.ts";

export type { DashboardPage } from "./dashboard-theme.ts";

type DashboardNavItem = {
    id: DashboardPage;
    to: DashboardPath;
    search?: { view?: string };
    label: string;
    icon: ComponentType<{ className?: string }>;
    group: DashboardNavGroup;
};

// Two parts: the platform (Models, Agents, MCP, Sandboxes, News, Help, Docs)
// and everything about you as one block:
// Credits and Quests, what you build (My listings, Keys),
// Activity, then your name, the way to Settings. A thin line opens each part. Signed out, the bottom holds the sign-in
// buttons.
const NAV_LINE_CLASS = "border-theme-text-strong/10";

type DashboardShellProps = PropsWithChildren<{
    navItems?: readonly DashboardNavItem[];
    avatarUrl?: string;
    accountArea?: ReactNode;
    accountName?: string;
    accountCard?: ReactNode;
    rowStatus?: Partial<Record<DashboardPage, ReactNode>>;
    signInBanner?: ReactNode;
    /** Who is signed in isn't known yet: holds the account button's place. */
    sessionLoading?: boolean;
}>;

type FooterLink = {
    label: string;
    href: string;
};

// Refunds sits by the purchase on Credits, where it matters.
const footerLinks: readonly FooterLink[] = [
    { label: "Terms", href: "https://pollinations.ai/terms" },
    { label: "Privacy", href: "https://pollinations.ai/privacy" },
];

export const DashboardShell: FC<DashboardShellProps> = ({
    navItems = DASHBOARD_NAV_ITEMS,
    avatarUrl,
    accountArea,
    accountName,
    accountCard,
    rowStatus,
    signInBanner,
    sessionLoading,
    children,
}) => {
    const [isDrawerOpen, setIsDrawerOpen] = useState(false);
    const drawerRef = useRef<HTMLDivElement>(null);
    const menuButtonRef = useRef<HTMLButtonElement>(null);
    const mainScrollRef = useRef<HTMLDivElement>(null);
    const mainRef = useRef<HTMLElement>(null);
    const location = useRouterState({ select: (state) => state.location });
    const activeNavItem = navItemFor(
        location.pathname,
        (location.search as { view?: unknown }).view,
    );
    const activePage = activeNavItem?.id;
    const sectionHash =
        activePage === "pollen" || activePage === "account"
            ? location.hash
            : "";

    useDashboardShellBodyClass();
    useScrollLock(isDrawerOpen);

    useEffect(() => {
        const meta = pageMeta(location.pathname);
        if (!meta) return;
        document.title = meta.title;
    }, [location.pathname]);

    const closeDrawer = useCallback(() => {
        const activeElement = document.activeElement;
        if (
            activeElement instanceof HTMLElement &&
            drawerRef.current?.contains(activeElement)
        ) {
            menuButtonRef.current?.focus({ preventScroll: true });
        }

        setIsDrawerOpen(false);
    }, []);

    useEffect(() => {
        if (!isDrawerOpen) return;

        function handleKeyDown(event: KeyboardEvent): void {
            if (event.key === "Escape") closeDrawer();
        }

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [closeDrawer, isDrawerOpen]);

    useEffect(() => {
        const scrollElement = mainScrollRef.current;
        if (!scrollElement) return;

        if (
            sectionHash === "buy-pollen" ||
            sectionHash === "connectors" ||
            sectionHash === "billing"
        ) {
            const target = scrollElement.querySelector(`#${sectionHash}`);
            if (target instanceof HTMLElement) {
                const scrollRect = scrollElement.getBoundingClientRect();
                const targetRect = target.getBoundingClientRect();
                const targetTop =
                    targetRect.top - scrollRect.top + scrollElement.scrollTop;

                scrollElement.scrollTo({
                    top: Math.max(0, targetTop - 24),
                    behavior: "auto",
                });
                return;
            }
        }

        scrollElement.scrollTo({ top: 0, behavior: "auto" });
    }, [activePage, sectionHash]);

    const rail = (
        <DashboardRail
            activePage={activePage}
            navItems={navItems}
            accountName={accountName}
            avatarUrl={avatarUrl}
            accountCard={accountCard}
            rowStatus={rowStatus}
            accountArea={accountArea}
            sessionLoading={sessionLoading}
            onNavigate={closeDrawer}
        />
    );

    return (
        <div className="flex h-dvh overflow-hidden bg-app-bg text-theme-text-strong">
            <button
                type="button"
                inert={isDrawerOpen}
                className="sr-only focus:not-sr-only focus:fixed focus:inset-x-2 focus:top-3 focus:z-50 focus:rounded-full focus:bg-theme-text-strong focus:px-4 focus:py-2 focus:font-medium focus:text-app-bg focus:outline-2 focus:outline-offset-2 focus:outline-theme-text-strong lg:focus:top-4 lg:focus:w-64"
                onClick={() => {
                    mainScrollRef.current?.scrollTo({ top: 0 });
                    mainRef.current?.focus({ preventScroll: true });
                }}
            >
                Skip to content
            </button>
            <div className="hidden lg:block">{rail}</div>
            <div
                ref={drawerRef}
                className={cn(
                    "fixed inset-0 z-40 transition-[visibility] lg:hidden",
                    isDrawerOpen
                        ? "pointer-events-auto visible delay-0"
                        : "pointer-events-none invisible delay-[420ms]",
                )}
                aria-hidden={!isDrawerOpen}
                inert={!isDrawerOpen}
            >
                <button
                    type="button"
                    className={cn(
                        "absolute inset-0 bg-black/40 transition-opacity ease-out",
                        "duration-[420ms]",
                        isDrawerOpen ? "opacity-100" : "opacity-0",
                    )}
                    onClick={closeDrawer}
                    aria-label="Close navigation"
                />
                <div
                    className={cn(
                        "absolute inset-y-0 left-0 flex w-[clamp(14.5rem,76vw,17rem)] transform-gpu flex-col overflow-hidden bg-app-bg transition-transform ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform",
                        "duration-[420ms]",
                        isDrawerOpen ? "translate-x-0" : "-translate-x-full",
                    )}
                >
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                        {rail}
                    </div>
                </div>
            </div>
            <div className="flex min-w-0 flex-1 flex-col lg:ml-68">
                <MobileMenuButton
                    buttonRef={menuButtonRef}
                    name={accountName}
                    avatarUrl={avatarUrl}
                    onOpen={() => setIsDrawerOpen(true)}
                />
                {signInBanner && (
                    <div
                        className={cn(
                            "shrink-0 lg:hidden",
                            isDrawerOpen && "invisible",
                        )}
                    >
                        {signInBanner}
                    </div>
                )}
                <ScrollArea
                    ref={mainScrollRef}
                    className={cn(
                        // The page starts on the profile row's line (the rail's py-4).
                        "relative min-h-0 min-w-0 flex-1 overscroll-contain px-0 pb-8 sm:px-4 lg:px-6 lg:pt-4",
                        activePage === "help" && "max-lg:scroll-pt-16",
                        // Without the banner, Help search shares the menu row.
                        !signInBanner &&
                            (activePage === "help"
                                ? "max-lg:[--menu-space:3rem]"
                                : "pt-16"),
                    )}
                >
                    <main
                        ref={mainRef}
                        tabIndex={-1}
                        className="mx-auto flex max-w-[800px] flex-col gap-3 outline-none"
                    >
                        {activePage !== "help" && (
                            <h1 className="sr-only">
                                {activeNavItem?.label ?? "Dashboard"}
                            </h1>
                        )}
                        {children}
                    </main>
                </ScrollArea>
            </div>
        </div>
    );
};

function useDashboardShellBodyClass(): void {
    useEffect(() => {
        document.documentElement.classList.add("polli-ui-shell");
        document.body.classList.add("polli-ui-shell");
        return () => {
            document.documentElement.classList.remove("polli-ui-shell");
            document.body.classList.remove("polli-ui-shell");
        };
    }, []);
}

type DashboardRailProps = {
    activePage?: DashboardPage;
    navItems: readonly DashboardNavItem[];
    accountName?: string;
    avatarUrl?: string;
    accountCard?: ReactNode;
    rowStatus?: Partial<Record<DashboardPage, ReactNode>>;
    accountArea?: ReactNode;
    sessionLoading?: boolean;
    onNavigate: () => void;
};

const DashboardRail: FC<DashboardRailProps> = ({
    activePage,
    navItems,
    accountName,
    avatarUrl,
    accountCard,
    rowStatus,
    accountArea,
    sessionLoading,
    onNavigate,
}) => {
    const rows = (group: DashboardNavGroup) =>
        navItems
            .filter((item) => item.group === group)
            .map((item) => (
                <Fragment key={item.id}>
                    {item.id === "news" && (
                        <hr className={cn("my-2", NAV_LINE_CLASS)} />
                    )}
                    <NavRow
                        item={item}
                        active={activePage === item.id}
                        rowStatus={rowStatus}
                        onNavigate={onNavigate}
                    />
                </Fragment>
            ));
    const yours = rows("yours");
    return (
        <aside
            data-theme="neutral"
            className={cn(
                "flex min-h-0 flex-1 flex-col px-2 py-4 lg:fixed lg:inset-y-0 lg:left-0 lg:z-30 lg:w-68",
                config.isolatedStaging &&
                    "pb-[calc(2rem+env(safe-area-inset-bottom))]",
            )}
            aria-label="Dashboard navigation"
        >
            {/* You first: your name (the way to Settings), or the sign-in
            buttons. The phone's drawer closes by tapping outside it. */}
            <div className="flex shrink-0 flex-col gap-2 pb-1">
                {accountName && (
                    <AccountLink
                        name={accountName}
                        avatarUrl={avatarUrl}
                        active={activePage === "account"}
                        onNavigate={onNavigate}
                    />
                )}
                {sessionLoading && <Skeleton className="h-12 rounded-full" />}
                {accountArea}
            </div>
            <ScrollArea
                // A size container: the guides under Docs show by its height.
                className="-mr-2 min-h-0 flex-1 pt-3 [container-type:size]"
                style={
                    {
                        "--polli-color-scrollbar-thumb":
                            "color-mix(in oklab, var(--polli-color-text-muted) 65%, transparent)",
                    } as CSSProperties
                }
            >
                {/* Signed out, a thin line sets the sign-in buttons apart from
                the pages, as the one above the footer does. */}
                {!accountName && !sessionLoading && (
                    <hr className={cn("mb-2", NAV_LINE_CLASS)} />
                )}
                {yours.length > 0 && (
                    <>
                        <nav
                            aria-label="Yours"
                            className="flex flex-col gap-0.5"
                        >
                            {yours}
                        </nav>
                        {accountCard}
                        <hr className={cn("my-2", NAV_LINE_CLASS)} />
                    </>
                )}
                <nav
                    aria-label="Pollinations"
                    className="flex flex-col gap-0.5"
                >
                    {rows("resources")}
                    <hr className={cn("my-2", NAV_LINE_CLASS)} />
                    <DocsRow />
                    <DocGuides />
                </nav>
            </ScrollArea>
            <div className={cn("shrink-0 border-t pt-3", NAV_LINE_CLASS)}>
                <DashboardFooter />
            </div>
        </aside>
    );
};

const MobileMenuButton: FC<{
    buttonRef: RefObject<HTMLButtonElement | null>;
    name?: string;
    avatarUrl?: string;
    onOpen: () => void;
}> = ({ buttonRef, name, avatarUrl, onOpen }) => (
    <button
        ref={buttonRef}
        type="button"
        // Light: the near-white circle darkens on hover, like the small copy
        // fields; dark already shows it by turning opaque.
        className="fixed left-3 top-3 z-30 flex h-10 w-10 items-center justify-center rounded-full bg-surface-menu/80 text-theme-text-strong backdrop-blur-md hover:bg-theme-text-muted/12 [.dark_&]:hover:bg-surface-menu lg:hidden"
        onClick={onOpen}
        aria-label="Open navigation"
    >
        {name ? (
            <ProfileAvatar name={name} src={avatarUrl} />
        ) : (
            <MenuIcon className="h-5 w-5" />
        )}
    </button>
);

const NavRow: FC<{
    item: DashboardNavItem;
    active: boolean;
    rowStatus?: Partial<Record<DashboardPage, ReactNode>>;
    onNavigate: () => void;
}> = ({ item, active, rowStatus, onNavigate }) => (
    <NavItem
        as={Link}
        to={item.to}
        // Agents and MCP share /agents and differ by `view`; Link can't type a
        // search across a union of routes, so it is passed untyped. An exact
        // `view` match keeps Agents from also counting as current on MCP.
        search={item.search as never}
        activeOptions={{ explicitUndefined: true }}
        data-theme="accent"
        icon={item.icon}
        active={active}
        onClick={onNavigate}
    >
        {item.label}
        {/* A row's marker, such as "New!": no counts or amounts here, the
            pages show those. On the honey of the current row it takes the
            row's dark text. */}
        {rowStatus?.[item.id] && (
            <span
                className={cn(
                    "ml-auto inline-flex min-w-0 items-center",
                    active && "[&_*]:text-current!",
                )}
            >
                {rowStatus[item.id]}
            </span>
        )}
    </NavItem>
);

// Docs opens the docs site, so it is drawn as a link, not a page row: same
// icon and spacing as the rows, link text with ↗ instead of the row's pill.
// The quiet icon copies all of it as plain text for an AI chat.
const DocsRow: FC = () => (
    <div className="flex items-center">
        <span className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-sm">
            <BookIcon className="h-4 w-4 shrink-0 text-ink-800" />
            <InlineLink href={genDocsUrl()}>Docs</InlineLink>
        </span>
        <CopyButton
            value={async () => {
                const res = await fetch(`${genDocsUrl()}/llm.txt`);
                return res.text();
            }}
            data-theme="accent"
            aria-label="Copy all docs as text"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-theme-text-muted transition-colors hover:bg-theme-fill-wash hover:text-theme-text-strong"
        >
            {(copied) => <CopyStateIcon copied={copied} className="h-4 w-4" />}
        </CopyButton>
    </div>
);

// A few guides straight under Docs. Each line shows only while the drawer has
// room for it above your section, so the guides never make it scroll.
// Each link is a 24px touch target (12px text + 6px padding each side), so
// every added guide needs 28px (24px + the 4px gap) of drawer height.
const DOC_GUIDES = [
    {
        label: "Quick start",
        tag: "quick-start",
        icon: RocketIcon,
        show: "[@container(min-height:15.3125rem)]:flex",
    },
    {
        label: "Pollinations Pay",
        tag: "pollinations-pay",
        icon: WalletIcon,
        show: "[@container(min-height:17.0625rem)]:flex",
    },
    {
        label: "Publish an agent",
        tag: "publish-an-agent",
        icon: BotIcon,
        show: "[@container(min-height:18.8125rem)]:flex",
    },
    {
        label: "Publish a model",
        tag: "publish-a-model",
        icon: BeakerIcon,
        show: "[@container(min-height:20.5625rem)]:flex",
    },
    // The catalog's order: Sandboxes, then MCP.
    {
        label: "Sandboxes",
        tag: "sandboxes",
        icon: TerminalIcon,
        show: "[@container(min-height:22.3125rem)]:flex",
    },
    {
        label: "MCP servers",
        tag: "mcp-servers",
        icon: McpIcon,
        show: "[@container(min-height:24.0625rem)]:flex",
    },
] as const;

const DocGuides: FC = () => (
    // Indented under Docs, lined up with its label.
    <div
        className={cn(
            "mb-1 ml-5 hidden flex-col gap-1 border-l py-1 pr-3 pl-[15px] text-xs [@container(min-height:15.3125rem)]:flex",
            NAV_LINE_CLASS,
        )}
    >
        {DOC_GUIDES.map(({ label, tag, icon: Icon, show }) => (
            <a
                key={tag}
                href={genDocsUrl(`/tag/${tag}`)}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(
                    "hidden items-center gap-2 py-1 text-theme-text-muted transition-colors hover:text-theme-text-strong",
                    show,
                )}
            >
                <span className="flex w-4 justify-center">
                    <Icon className="h-3.5 w-3.5" />
                </span>
                {label}
            </a>
        ))}
    </div>
);

// One line signs off the rail: the logo, the small print, the colour toggle.
const DashboardFooter: FC = () => (
    <div className="flex items-center gap-3 pl-1">
        <a
            href={config.websiteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex shrink-0 text-theme-text-strong"
            aria-label="Pollinations"
        >
            <BrandMark variant="mark" className="h-6 w-6" />
        </a>
        <nav
            aria-label="Legal"
            className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] leading-none text-theme-text-muted"
        >
            {footerLinks.map((link, index) => (
                <Fragment key={link.href}>
                    {index > 0 && <span aria-hidden="true">·</span>}
                    <a
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="transition-colors hover:text-theme-text-strong"
                    >
                        {link.label}
                    </a>
                </Fragment>
            ))}
        </nav>
        {/* accent on the toggle's active icon, over the neutral rail */}
        {/* flex, not inline: no text line, so no descender space below */}
        <span data-theme="accent" className="flex shrink-0">
            <ColorModeToggle />
        </span>
    </div>
);

// Who is signed in, at the top of the rail, and the way to Settings (profile,
// connections, sign out). A button rather than a row: the quiet surface pill when Settings isn't
// open, the accent fill when it is.
const AccountLink: FC<{
    name: string;
    avatarUrl?: string;
    active: boolean;
    onNavigate: () => void;
}> = ({ name, avatarUrl, active, onNavigate }) => (
    <Button
        as={Link}
        to="/account"
        data-theme="accent"
        intent={active ? undefined : "surface"}
        aria-current={active ? "page" : undefined}
        onClick={onNavigate}
        className="w-full self-stretch justify-start gap-2 py-1.5 pr-3 pl-1.5"
    >
        <ProfileAvatar name={name} src={avatarUrl} />
        <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate">{name}</span>
            <span className="text-xs font-normal">Settings</span>
        </span>
        <ChevronIcon className="ml-auto -rotate-90 opacity-60" />
    </Button>
);
