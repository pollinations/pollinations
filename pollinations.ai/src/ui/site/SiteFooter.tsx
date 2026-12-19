import { BrandMark, Eyebrow, IconButton, InlineLink } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import { DOCS_URL, SOCIAL } from "./links";

const COLUMNS = [
    {
        heading: "Build",
        links: [
            { href: DOCS_URL, label: "Docs" },
            { href: "https://enter.pollinations.ai/models", label: "Models" },
            { href: "https://enter.pollinations.ai", label: "Dashboard" },
            { href: "https://enter.pollinations.ai/help", label: "Help" },
        ],
    },
    {
        heading: "Explore",
        links: [
            { to: "/", label: "Hello" },
            { to: "/apps", label: "Apps" },
            { to: "/play", label: "Play" },
            { to: "/community", label: "Community" },
        ],
    },
    {
        heading: "Project",
        links: [
            { to: "/privacy", label: "Privacy" },
            { to: "/terms", label: "Terms" },
            // Payment providers generally require this to be reachable.
            { to: "/refunds", label: "Refunds" },
        ],
    },
] as const;

export function SiteFooter() {
    return (
        <footer className="site-shell">
            <div className="site-gutter grid grid-cols-1 gap-x-10 gap-y-7 pt-8 pb-10 min-[880px]:grid-cols-[minmax(0,1fr)_auto] min-[880px]:gap-y-4 min-[880px]:pt-11 min-[880px]:pb-14">
                <div className="flex max-w-xs flex-col gap-4">
                    <BrandMark className="size-11 text-theme-text-strong" />
                    <p className="text-sm text-theme-text-muted">
                        <span className="block">
                            Open infrastructure for AI builders
                        </span>
                        <span className="block">
                            Built with the community, in the open
                        </span>
                    </p>
                    <nav aria-label="Social links" className="flex gap-1">
                        {SOCIAL.map(({ href, label, Icon }) => (
                            <IconButton
                                key={href}
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                variant="ghost"
                                size="md"
                                className="min-h-11 min-w-11 min-[880px]:min-h-9 min-[880px]:min-w-9"
                                aria-label={label}
                            >
                                <Icon className="h-4 w-4" />
                            </IconButton>
                        ))}
                    </nav>
                </div>
                <div className="grid grid-cols-3 gap-x-4 min-[880px]:col-start-2 min-[880px]:row-span-2 min-[880px]:row-start-1 min-[880px]:flex min-[880px]:flex-wrap min-[880px]:gap-12">
                    {COLUMNS.map((column) => (
                        <div
                            key={column.heading}
                            className="flex flex-col gap-1.5 min-[880px]:gap-2"
                        >
                            <Eyebrow size="chrome">{column.heading}</Eyebrow>
                            {/* One quiet link style; ↗ marks only the ones that leave the site. */}
                            {column.links.map((link) =>
                                "to" in link ? (
                                    <InlineLink
                                        key={link.label}
                                        as={Link}
                                        to={link.to}
                                        external={false}
                                        tone="quiet"
                                        size="footer"
                                        className="flex min-h-6 w-fit items-center py-0.5 min-[880px]:py-0"
                                    >
                                        {link.label}
                                    </InlineLink>
                                ) : (
                                    <InlineLink
                                        key={link.label}
                                        href={link.href}
                                        tone="quiet"
                                        size="footer"
                                        className="flex min-h-6 w-fit items-center py-0.5 min-[880px]:py-0"
                                    >
                                        {link.label}
                                    </InlineLink>
                                ),
                            )}
                        </div>
                    ))}
                </div>
                <p className="text-xs text-theme-text-muted">
                    <span className="block">
                        © {new Date().getFullYear()} Myceli.AI OÜ, Tallinn,
                        Estonia
                    </span>
                    <span className="block">
                        Payments by Stripe ·{" "}
                        <InlineLink
                            href="mailto:hello@pollinations.ai"
                            tone="quiet"
                        >
                            hello@pollinations.ai
                        </InlineLink>
                    </span>
                </p>
            </div>
        </footer>
    );
}
