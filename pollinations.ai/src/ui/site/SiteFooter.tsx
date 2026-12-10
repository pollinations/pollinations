import { BrandMark, Eyebrow, IconButton, InlineLink } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import { type MessageKey, useT } from "../../i18n";
import { DOCS_URL, SOCIAL } from "./links";

const COLUMNS = [
    {
        heading: "footer.build",
        links: [
            { href: DOCS_URL, key: "footer.docs" },
            {
                href: "https://enter.pollinations.ai/models",
                key: "footer.models",
            },
            {
                href: "https://enter.pollinations.ai",
                key: "footer.dashboard",
            },
        ],
    },
    {
        heading: "footer.explore",
        links: [
            { to: "/", key: "footer.hello" },
            { to: "/apps", key: "footer.apps" },
            { to: "/play", key: "footer.play" },
            { to: "/community", key: "footer.community" },
        ],
    },
    {
        heading: "footer.project",
        links: [
            { to: "/privacy", key: "footer.privacy" },
            { to: "/terms", key: "footer.terms" },
            // Payment providers generally require this to be reachable.
            { to: "/refunds", key: "footer.refunds" },
        ],
    },
] as const satisfies readonly {
    heading: MessageKey;
    links: readonly (
        | { href: string; key: MessageKey }
        | {
              to: string;
              key: MessageKey;
          }
    )[];
}[];

export function SiteFooter() {
    const t = useT();
    return (
        <footer className="site-shell hidden min-[880px]:block">
            <div className="site-gutter flex flex-wrap justify-between gap-10 pt-11 pb-14">
                <div className="flex max-w-xs flex-col gap-4">
                    <BrandMark className="size-11 text-theme-text-strong" />
                    <p className="text-sm text-theme-text-muted">
                        <span className="block">{t("footer.tagline1")}</span>
                        <span className="block">{t("footer.tagline2")}</span>
                    </p>
                    <nav aria-label={t("footer.social")} className="flex gap-1">
                        {SOCIAL.map(({ href, label, Icon }) => (
                            <IconButton
                                key={href}
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                variant="ghost"
                                size="md"
                                aria-label={label}
                            >
                                <Icon className="h-4 w-4" />
                            </IconButton>
                        ))}
                    </nav>
                    <p className="text-xs text-theme-text-muted">
                        <span className="block">
                            © {new Date().getFullYear()} Myceli.AI OÜ, Tallinn,
                            Estonia
                        </span>
                        <span className="block">
                            {t("footer.payments")} ·{" "}
                            <InlineLink
                                href="mailto:hello@pollinations.ai"
                                tone="quiet"
                            >
                                hello@pollinations.ai
                            </InlineLink>
                        </span>
                    </p>
                </div>
                <div className="flex flex-wrap gap-12">
                    {COLUMNS.map((column) => (
                        <div
                            key={column.heading}
                            className="flex flex-col gap-2"
                        >
                            <Eyebrow size="chrome">{t(column.heading)}</Eyebrow>
                            {/* One quiet link style; ↗ marks only the ones that leave the site. */}
                            {column.links.map((link) =>
                                "to" in link ? (
                                    <InlineLink
                                        key={link.key}
                                        as={Link}
                                        to={link.to}
                                        external={false}
                                        tone="quiet"
                                        size="footer"
                                        className="w-fit"
                                    >
                                        {t(link.key)}
                                    </InlineLink>
                                ) : (
                                    <InlineLink
                                        key={link.key}
                                        href={link.href}
                                        tone="quiet"
                                        size="footer"
                                        className="w-fit"
                                    >
                                        {t(link.key)}
                                    </InlineLink>
                                ),
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </footer>
    );
}
