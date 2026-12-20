import {
    BookIcon,
    BrandMark,
    Button,
    Chip,
    ColorModeToggle,
    DiscordIcon,
    Drawer,
    DropdownItem,
    ExternalLinkButton,
    formatCount,
    GitHubIcon,
    IconButton,
    LiveDot,
    LogInIcon,
    MenuIcon,
    SocialCount,
    TabButton,
} from "@pollinations/ui";
import polliLockupBlack from "@pollinations/ui/brand/polli/polli-lockup-horizontal-black.png";
import polliLockupWhite from "@pollinations/ui/brand/polli/polli-lockup-horizontal-white.png";
import { Link, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { useDiscordPresence, useRepoStars } from "../../data/community";
import { DOCS_URL, MODELS_URL, SOCIAL } from "./links";
import { useHideOnScroll, useScrolled } from "./useHideOnScroll";

const NAV = [
    { to: "/play", label: "Playground" },
    { href: MODELS_URL, label: "Models & pricing" },
    { to: "/apps", label: "Apps" },
    { to: "/community", label: "Community" },
] as const;

const LEGAL = [
    { to: "/terms", label: "Terms" },
    { to: "/privacy", label: "Privacy" },
] as const;

const [GITHUB, DISCORD, ...OTHER_SOCIAL] = SOCIAL;

// Docs is read beside the site, so it opens a new tab; Sign in moves you
// into your account, so it stays in this one.
const ACCOUNT_ACTIONS = [
    { href: DOCS_URL, label: "Docs", Icon: BookIcon, external: true },
    {
        href: "https://enter.pollinations.ai",
        label: "Sign in",
        Icon: LogInIcon,
        external: false,
    },
] as const;

function MainLinks({
    pathname,
    close,
}: {
    pathname: string;
    close?: () => void;
}) {
    return NAV.map((item) => {
        const props = {
            children: item.label,
            intent: "brand" as const,
            size: close ? ("lg" as const) : ("md" as const),
            className: close
                ? "w-full justify-start px-4"
                : "px-2! text-sm! whitespace-nowrap",
            onClick: close,
        };
        return "href" in item ? (
            <TabButton
                key={item.href}
                as="a"
                href={item.href}
                active={false}
                {...props}
            />
        ) : (
            <TabButton
                key={item.to}
                as={Link}
                to={item.to}
                active={pathname.startsWith(item.to)}
                {...props}
            />
        );
    });
}

function MenuUtilities({ close }: { close: () => void }) {
    const { data: repoStars } = useRepoStars();
    const { data: discordOnline } = useDiscordPresence({ refreshMs: 300_000 });
    return (
        <>
            <DropdownItem
                as="a"
                href={GITHUB.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={close}
                className="site-drawer-social-link"
            >
                <GitHubIcon className="h-4 w-4 shrink-0" />
                <span className="site-drawer-social-label">{GITHUB.label}</span>
                {repoStars !== null && (
                    <Chip intent="neutral" size="sm">
                        {formatCount(repoStars)} stars
                    </Chip>
                )}
            </DropdownItem>
            <DropdownItem
                as="a"
                href={DISCORD.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={close}
                aria-label={
                    discordOnline === null
                        ? "Discord"
                        : `Discord: ${discordOnline.toLocaleString()} users online now`
                }
                className="site-drawer-social-link"
            >
                <DiscordIcon className="h-4 w-4 shrink-0" />
                <span className="site-drawer-social-label">
                    {DISCORD.label}
                </span>
                {discordOnline !== null && (
                    <SocialCount as="span" network="discord" showIcon={false}>
                        {formatCount(discordOnline)} online
                        <LiveDot />
                    </SocialCount>
                )}
            </DropdownItem>
            <footer className="mt-1 flex items-center gap-2 border-t border-theme-text-strong/10 px-2 pt-2">
                {OTHER_SOCIAL.map(({ href, label, Icon }) => (
                    <IconButton
                        key={href}
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="ghost"
                        size="md"
                        className="min-h-11 min-w-11"
                        aria-label={label}
                        onClick={close}
                    >
                        <Icon className="h-4 w-4" />
                    </IconButton>
                ))}
            </footer>
        </>
    );
}

export function SiteHeader() {
    const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
    const [hasFocus, setHasFocus] = useState(false);
    const scrolled = useScrolled();
    const scrolledAway = useHideOnScroll();
    const pathname = useRouterState({
        select: (state) => state.location.pathname,
    });

    const home = pathname === "/";

    // A translated header can still receive keyboard focus. Keep its focused
    // controls visible, just as when the mobile drawer is open.
    const hidden = scrolledAway && !mobileMenuOpen && !hasFocus;

    return (
        <header
            onFocusCapture={() => setHasFocus(true)}
            onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget))
                    setHasFocus(false);
            }}
            className={`site-header inset-x-0 top-0 z-30 bg-transparent transition-transform duration-300 min-[880px]:py-5 motion-reduce:transition-none ${home ? "sticky py-2" : "pointer-events-none fixed py-4 sm:py-5 min-[880px]:pointer-events-auto min-[880px]:sticky"} ${
                hidden ? "-translate-y-full" : "translate-y-0"
            }`}
        >
            <div
                aria-hidden="true"
                className={`site-header-dissolve pointer-events-none absolute inset-x-0 top-0 ${home ? "" : "hidden"} h-40 transition-opacity duration-300 min-[880px]:block motion-reduce:transition-none ${
                    scrolled && !hidden ? "opacity-100" : "opacity-0"
                }`}
            />
            <div className="site-shell relative z-10">
                <div className="site-gutter site-header-gutter flex items-center justify-between gap-3 lg:gap-6">
                    <div className="flex min-w-0 items-center gap-3 lg:gap-6 xl:gap-10">
                        <Link
                            to="/"
                            className={`${home ? "flex" : "hidden"} w-32 shrink-0 items-center rounded-md sm:w-36 xl:w-44 text-theme-text-strong transition-transform duration-200 hover:-translate-y-0.5 active:translate-y-0 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-theme-border min-[880px]:flex motion-reduce:transition-none motion-reduce:hover:translate-y-0`}
                            aria-label="pollinations.ai home"
                        >
                            <img
                                src={polliLockupBlack}
                                alt=""
                                className="w-full [.dark_&]:hidden"
                            />
                            <img
                                src={polliLockupWhite}
                                alt=""
                                className="hidden w-full [.dark_&]:block"
                            />
                        </Link>
                        <nav
                            aria-label="Primary"
                            className="hidden min-[880px]:flex lg:gap-1 xl:gap-3"
                        >
                            <MainLinks pathname={pathname} />
                        </nav>
                    </div>
                    <div className="pointer-events-auto flex shrink-0 items-center gap-2">
                        {ACCOUNT_ACTIONS.map(
                            ({ href, label, Icon, external }) => (
                                <ExternalLinkButton
                                    key={href}
                                    href={href}
                                    external={external}
                                    intent="surface"
                                    icon={<Icon className="h-4 w-4" />}
                                    className="hidden shrink-0 min-[880px]:inline-flex"
                                >
                                    {label}
                                </ExternalLinkButton>
                            ),
                        )}
                        <div
                            className={`${home ? "flex" : "hidden"} h-9 items-center min-[880px]:flex`}
                        >
                            <ColorModeToggle />
                        </div>
                        <Button
                            aria-label="Open menu"
                            aria-expanded={mobileMenuOpen}
                            aria-controls="mobile-site-menu"
                            onClick={() => setMobileMenuOpen(true)}
                            className={`${home ? "w-11 min-w-11! px-0!" : "mt-2 min-w-[5.5rem] gap-2 px-3"} h-11 min-[880px]:hidden [&>svg]:size-6`}
                        >
                            {!home && <BrandMark className="size-6.5" />}
                            <MenuIcon />
                        </Button>

                        <Drawer
                            open={mobileMenuOpen}
                            onOpenChange={setMobileMenuOpen}
                            ariaLabel="Site navigation"
                            side="right"
                            contentClassName="w-[min(18.75rem,78vw)]"
                        >
                            <div className="flex min-h-0 flex-1 flex-col gap-3 p-3.5">
                                {/* Polli and the name, as on Enter. No close
                                    button: tapping outside or Escape closes
                                    the drawer. */}
                                <Link
                                    to="/"
                                    onClick={() => setMobileMenuOpen(false)}
                                    aria-label="pollinations.ai home"
                                    className="flex shrink-0 px-2"
                                >
                                    <img
                                        src={polliLockupBlack}
                                        alt=""
                                        className="h-auto w-full max-w-60 [.dark_&]:hidden"
                                    />
                                    <img
                                        src={polliLockupWhite}
                                        alt=""
                                        className="hidden h-auto w-full max-w-60 [.dark_&]:block"
                                    />
                                </Link>
                                <nav
                                    id="mobile-site-menu"
                                    aria-label="Mobile navigation"
                                    className="flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto"
                                >
                                    <div
                                        className={`flex flex-col gap-1.5 rounded-card bg-surface-opaque p-2.5 ${
                                            mobileMenuOpen
                                                ? "site-drawer-card-enter"
                                                : ""
                                        }`}
                                    >
                                        <MainLinks
                                            pathname={pathname}
                                            close={() =>
                                                setMobileMenuOpen(false)
                                            }
                                        />
                                    </div>
                                    {/* The same white pills as the desktop
                                        header, on the drawer background. */}
                                    <div
                                        className={`site-drawer-card-delay-1 grid grid-cols-2 gap-2 px-2.5 ${
                                            mobileMenuOpen
                                                ? "site-drawer-card-enter"
                                                : ""
                                        }`}
                                    >
                                        {ACCOUNT_ACTIONS.map(
                                            ({
                                                href,
                                                label,
                                                Icon,
                                                external,
                                            }) => (
                                                <ExternalLinkButton
                                                    key={href}
                                                    href={href}
                                                    external={external}
                                                    intent="surface"
                                                    icon={
                                                        <Icon className="h-4 w-4 shrink-0" />
                                                    }
                                                    onClick={() =>
                                                        setMobileMenuOpen(false)
                                                    }
                                                    className="h-11 w-full px-3"
                                                >
                                                    {label}
                                                </ExternalLinkButton>
                                            ),
                                        )}
                                    </div>
                                    <div
                                        className={`site-drawer-card-delay-2 mt-auto flex flex-col gap-0.5 rounded-card bg-surface-opaque p-2.5 ${
                                            mobileMenuOpen
                                                ? "site-drawer-card-enter"
                                                : ""
                                        }`}
                                    >
                                        <MenuUtilities
                                            close={() =>
                                                setMobileMenuOpen(false)
                                            }
                                        />
                                    </div>
                                    {/* One line signs off the drawer, as on
                                        Enter: the logo, the small print, the
                                        colour toggle. */}
                                    <div className="flex shrink-0 items-center gap-3 px-1.5 pt-0.5 text-xs text-theme-text-muted">
                                        <BrandMark className="size-6 shrink-0 text-theme-text-strong" />
                                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                            {LEGAL.map((item, index) => (
                                                <span
                                                    key={item.to}
                                                    className="flex items-center gap-1.5"
                                                >
                                                    {index > 0 && (
                                                        <span aria-hidden="true">
                                                            ·
                                                        </span>
                                                    )}
                                                    <Link
                                                        to={item.to}
                                                        onClick={() =>
                                                            setMobileMenuOpen(
                                                                false,
                                                            )
                                                        }
                                                        className="inline-flex min-h-11 items-center px-1 transition-colors hover:text-theme-text-strong"
                                                    >
                                                        {item.label}
                                                    </Link>
                                                </span>
                                            ))}
                                        </div>
                                        <ColorModeToggle />
                                    </div>
                                </nav>
                            </div>
                        </Drawer>
                    </div>
                </div>
            </div>
        </header>
    );
}
