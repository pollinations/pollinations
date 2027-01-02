import {
    CardIcon,
    ChevronIcon,
    CodeIcon,
    CopyButton,
    CopyStateIcon,
    DiscordIcon,
    GitHubIcon,
    Heading,
    IconTile,
    KeyIcon,
    LinkCard,
    MailIcon,
    RocketIcon,
    ShieldCheckIcon,
    SparklesIcon,
    Surface,
    TabButton,
    WalletIcon,
    WarningIcon,
} from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import type { ComponentType, ReactNode } from "react";
import type { HelpQuestion, helpSections } from "./help-topics.ts";

const topics: Record<
    string,
    {
        icon: ComponentType<{ className?: string }>;
        color: string;
    }
> = {
    "start-here": { icon: RocketIcon, color: "text-intent-success-text" },
    "something-went-wrong": {
        icon: WarningIcon,
        color: "text-intent-warning-text",
    },
    "what-can-i-make": {
        icon: SparklesIcon,
        color: "text-intent-alpha-text",
    },
    "credits-and-quests": { icon: WalletIcon, color: "text-intent-free-text" },
    "payments-and-refunds": {
        icon: CardIcon,
        color: "text-intent-info-text",
    },
    "keys-and-connected-apps": {
        icon: KeyIcon,
        color: "text-intent-warning-text",
    },
    "build-publish-and-earn": {
        icon: CodeIcon,
        color: "text-intent-alpha-text",
    },
    "privacy-and-safety": {
        icon: ShieldCheckIcon,
        color: "text-intent-info-text",
    },
};

export function HelpRow({
    item,
    open,
    onSelect,
    children,
}: {
    item: HelpQuestion;
    open?: boolean;
    onSelect?: (id: string) => void;
    children: ReactNode;
}) {
    const id = item.anchors[0];

    return (
        <details
            id={onSelect ? id : undefined}
            name={onSelect ? undefined : "help-answer"}
            open={open}
            className="group min-w-0 scroll-mt-2 lg:scroll-mt-16 rounded-card bg-surface-opaque [&:not([open]):hover]:bg-theme-fill-wash"
            onToggle={(event) => {
                // Native toggles include keyboard activation and browser Find.
                if (event.currentTarget.open !== open)
                    onSelect?.(open ? "" : id);
            }}
        >
            <summary className="polli-control cursor-pointer list-none rounded-card px-3.5 py-3 sm:px-4 [&::-webkit-details-marker]:hidden">
                <h3 className="flex items-center justify-between gap-3 text-left font-body text-base font-semibold tracking-normal leading-snug text-theme-text-strong">
                    <span className="min-w-0">{item.question}</span>
                    <ChevronIcon className="size-4 shrink-0 text-theme-text-muted group-open:rotate-180" />
                </h3>
            </summary>
            <div className="flex min-w-0 flex-col gap-3 px-3.5 pb-4 pt-1 font-normal text-theme-text-base sm:px-4">
                {/* Without JS, targeting content inside a closed details opens it. */}
                {!onSelect && (
                    <div>
                        {item.anchors.map((anchor) => (
                            <span id={anchor} key={anchor} />
                        ))}
                    </div>
                )}
                {children}
            </div>
        </details>
    );
}

// Plain links and native disclosures also work before the dashboard mounts.
function staticQuestion(item: HelpQuestion) {
    return (
        <HelpRow key={item.anchors[0]} item={item}>
            <Markdown>{item.answer}</Markdown>
        </HelpRow>
    );
}

export function HelpLayout({
    sections,
    search,
    results,
    questionRow = staticQuestion,
}: {
    sections: typeof helpSections;
    search?: ReactNode;
    results?: ReactNode;
    questionRow?: (item: HelpQuestion) => ReactNode;
}) {
    return (
        <div
            id="faq"
            className="flex min-w-0 scroll-mt-2 lg:scroll-mt-16 flex-col gap-3"
        >
            <h1 className="sr-only">Help</h1>
            {search}
            {!results && (
                <nav
                    aria-label="Help topics"
                    className="flex flex-wrap gap-1.5 px-4 sm:px-0"
                >
                    {sections.map(({ id, title }) => (
                        <TabButton
                            as="a"
                            key={id}
                            href={`#${id}`}
                            active={false}
                        >
                            {title}
                        </TabButton>
                    ))}
                    <TabButton as="a" href="#contact" active={false}>
                        Contact
                    </TabButton>
                </nav>
            )}
            {results ??
                sections.map(({ id, title, questions }) => {
                    const { icon: Icon, color } = topics[id] ?? {};
                    return (
                        <Surface
                            as="section"
                            key={id}
                            id={id}
                            variant="panel"
                            className="flex scroll-mt-2 lg:scroll-mt-16 flex-col gap-2 sm:gap-2.5"
                        >
                            <Heading
                                as="h2"
                                size="section"
                                className="mb-2 flex items-center gap-2.5"
                            >
                                {Icon && (
                                    <Icon
                                        aria-hidden="true"
                                        className={`size-6 shrink-0 ${color}`}
                                    />
                                )}
                                {title}
                            </Heading>
                            {questions.map((item) => questionRow(item))}
                        </Surface>
                    );
                })}
        </div>
    );
}

const contacts = [
    {
        label: "Discord",
        description: "Ask the community",
        href: "https://discord.gg/k9F7SyTgqn",
        icon: DiscordIcon,
        color: "var(--polli-color-alpha-text)",
    },
    {
        label: "GitHub",
        description: "Report a bug",
        href: "https://github.com/pollinations/pollinations/issues",
        icon: GitHubIcon,
        color: "var(--polli-color-text-strong)",
    },
    {
        label: "General support",
        description: "hello@pollinations.ai",
        icon: MailIcon,
        color: "var(--polli-color-info-text)",
    },
    {
        label: "Billing",
        description: "billing@pollinations.ai",
        icon: MailIcon,
        color: "var(--polli-color-info-text)",
    },
];

const contactClass = "polli:flex-row polli:items-center polli:p-3 polli:pr-9";

export function HelpContacts() {
    return (
        <Surface
            variant="panel"
            as="section"
            id="contact"
            className="@container flex scroll-mt-16 flex-col gap-4"
        >
            <Heading as="h2" size="section">
                Contact
            </Heading>
            <div className="grid gap-2 @min-[36rem]:grid-cols-2">
                {contacts.map(({ label, description, href, icon, color }) => {
                    const content = (
                        <>
                            <IconTile icon={icon} color={color} />
                            <span className="flex min-w-0 flex-col gap-0.5 leading-snug">
                                <span className="font-semibold text-theme-text-strong">
                                    {label}
                                </span>
                                <span className="text-sm leading-snug text-theme-text-base [overflow-wrap:anywhere]">
                                    {description}
                                </span>
                            </span>
                        </>
                    );
                    return href ? (
                        <LinkCard
                            key={label}
                            href={href}
                            className={contactClass}
                        >
                            {content}
                        </LinkCard>
                    ) : (
                        <CopyButton
                            key={label}
                            value={description}
                            aria-label={`Copy ${label.toLowerCase()} email address, ${description}`}
                            className="min-w-0 rounded-card text-left"
                        >
                            {(copied) => (
                                <LinkCard as="span" className={contactClass}>
                                    {content}
                                    <CopyStateIcon
                                        copied={copied}
                                        aria-hidden="true"
                                        className="absolute right-4 top-4 size-4 text-theme-text-soft"
                                    />
                                </LinkCard>
                            )}
                        </CopyButton>
                    );
                })}
            </div>
        </Surface>
    );
}

export function StaticHelp({ sections }: { sections: typeof helpSections }) {
    return (
        <main
            className="mx-auto flex max-w-[800px] flex-col gap-3"
            data-static-help=""
        >
            <HelpLayout sections={sections} />
            <HelpContacts />
        </main>
    );
}
