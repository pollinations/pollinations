import {
    CardIcon,
    ChevronIcon,
    CodeIcon,
    DiscordIcon,
    Heading,
    IconTile,
    KeyIcon,
    LinkCard,
    MailIcon,
    PulseIcon,
    RocketIcon,
    ShieldCheckIcon,
    SparklesIcon,
    Surface,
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
        label?: string;
    }
> = {
    "start-here": { icon: RocketIcon, color: "text-intent-success-text" },
    "something-went-wrong": {
        icon: WarningIcon,
        color: "text-intent-warning-text",
        label: "Troubleshooting",
    },
    "what-can-i-make": {
        icon: SparklesIcon,
        color: "text-intent-alpha-text",
        label: "Create",
    },
    "credits-and-quests": { icon: WalletIcon, color: "text-intent-free-text" },
    "payments-and-refunds": {
        icon: CardIcon,
        color: "text-intent-info-text",
        label: "Payments",
    },
    "keys-and-connected-apps": {
        icon: KeyIcon,
        color: "text-intent-warning-text",
        label: "Keys & Apps",
    },
    "build-publish-and-earn": {
        icon: CodeIcon,
        color: "text-intent-alpha-text",
        label: "Build & Earn",
    },
    "privacy-and-safety": {
        icon: ShieldCheckIcon,
        color: "text-intent-info-text",
    },
};

export function HelpRow({
    item,
    open,
    preview,
    onSelect,
    children,
}: {
    item: HelpQuestion;
    open?: boolean;
    preview?: string;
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
                    <span className="min-w-0">
                        {preview && (
                            <span className="mb-1 block text-xs font-medium text-theme-text-muted">
                                {item.topic}
                            </span>
                        )}
                        {item.question}
                        {preview && !open && (
                            <span className="mt-1 block truncate text-sm font-normal text-theme-text-base">
                                {preview}
                            </span>
                        )}
                    </span>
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
            <Surface
                variant="panel"
                className={
                    results
                        ? "flex flex-col gap-4 max-lg:contents"
                        : "flex flex-col gap-4"
                }
            >
                <Heading
                    as="h1"
                    size="section"
                    className={results ? "max-lg:sr-only" : undefined}
                >
                    Help
                </Heading>
                {search}
                {!results && (
                    <nav
                        aria-label="Help topics"
                        className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 sm:gap-2"
                    >
                        {sections.map(({ id, title }) => (
                            <a
                                key={id}
                                href={`#${id}`}
                                className="polli-control rounded-full bg-surface-opaque px-1.5 py-2 text-center text-sm font-medium text-theme-text-strong hover:bg-theme-fill-wash"
                            >
                                {topics[id]?.label ?? title}
                            </a>
                        ))}
                    </nav>
                )}
            </Surface>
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
        label: "Email support",
        description: "Ask us privately",
        href: "mailto:hello@pollinations.ai",
        icon: MailIcon,
        color: "var(--polli-color-info-text)",
    },
    {
        label: "Model monitor",
        description: "Check for outages",
        href: "https://model-monitor.pollinations.ai",
        icon: PulseIcon,
        color: "var(--polli-color-success-text)",
    },
];

export function HelpContacts() {
    return (
        <Surface variant="panel" as="section" className="flex flex-col gap-4">
            <Heading as="h2" size="section">
                Still stuck?
            </Heading>
            <div className="grid gap-2 md:grid-cols-3">
                {contacts.map(({ label, description, href, icon, color }) => (
                    <LinkCard
                        key={href}
                        href={href}
                        className="polli:flex-row polli:items-center polli:p-3"
                    >
                        <IconTile icon={icon} color={color} />
                        <span className="flex flex-col">
                            <span className="font-semibold text-theme-text-strong">
                                {label}
                            </span>
                            <span className="text-sm text-theme-text-base">
                                {description}
                            </span>
                        </span>
                    </LinkCard>
                ))}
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
