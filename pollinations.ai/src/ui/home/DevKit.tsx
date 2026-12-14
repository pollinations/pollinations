import type { ModelCategory } from "@pollinations/sdk";
import {
    AppIcon,
    AudioIcon,
    BeakerIcon,
    BookIcon,
    ChatIcon,
    Chip,
    CloudUploadIcon,
    ContentHeader,
    cn,
    ExternalLinkButton,
    ExternalLinkIcon,
    formatCount,
    GlobeIcon,
    Heading,
    type IconProps,
    IconTile,
    ImageIcon,
    InlineLink,
    LinkCard,
    LockIcon,
    McpIcon,
    RobotIcon,
    SearchIcon,
    SproutIcon,
    Surface,
    TerminalIcon,
    Text,
    VideoIcon,
    WalletIcon,
} from "@pollinations/ui";
import { modalityBgVar, modalityTextColor } from "@pollinations/ui/gen";
import { PaidChip } from "@pollinations/ui/wallet";
import type { ComponentType, ReactNode } from "react";
import { LINKS } from "../../copy/content/socialLinks";
import { useMcpServers, usePlatformStats } from "../../data/publicStats";

type Feature = {
    title: string;
    /** Short copy; wrap the phrase worth skimming in <Em>. */
    body: ReactNode;
    /** A line under the title: a live catalog count, or a fixed note. */
    catalogCount?: "agents";
    note?: string;
    /** Pills shown between the header and the body. */
    chips?: string[];
    links: { label: string; href: string }[];
    icon: ComponentType<IconProps>;
    /** Live detail shown between the header and the body. */
    detail?: ComponentType<{ color?: string }>;
    /** The icon's colour, from the Models cards; without one the card takes
     * the wallet's paid gold, like the Community card. */
    color?: string;
    /** A Models-card background, for the publish cards. */
    tint?: string;
};

/** The phrase a skimming reader should catch in a card's copy. */
function Em({ children }: { children: ReactNode }) {
    return (
        <Text as="strong" size="sm" tone="strong" weight="semibold">
            {children}
        </Text>
    );
}

// Agents and tools lead, after the Models section, mirroring the headline's
// models, agents, tools.
const BUILD_FEATURES: Feature[] = [
    {
        title: "Agents",
        catalogCount: "agents",
        chips: ["Prompt + tools", "Code (agent.ts)", "Your own server"],
        body: (
            <>
                <Em>Call an agent like a model</Em>, or build your own. We host
                prompt and code agents.
            </>
        ),
        links: [
            {
                label: "Explore agents",
                href: "https://enter.pollinations.ai/agents",
            },
        ],
        icon: RobotIcon,
        color: "var(--polli-color-modality-audio)",
    },
    {
        title: "Sandboxes",
        chips: ["SSH", "VS Code", "E2B or Azure"],
        body: (
            <>
                <Em>A Linux computer in the cloud</Em> for you or your agents.
                Paused sandboxes cost nothing.
            </>
        ),
        links: [
            {
                label: "Open Sandboxes",
                href: "https://enter.pollinations.ai/sandboxes",
            },
            {
                label: "Sandboxes guide",
                href: "https://gen.pollinations.ai/docs/tag/sandboxes",
            },
        ],
        icon: TerminalIcon,
        color: "var(--polli-color-modality-realtime)",
    },
    {
        title: "Hosted MCP tools",
        body: (
            <>
                <Em>A private computer, web search and connected apps</Em> like
                Gmail. Use them in your agents or any MCP client.
            </>
        ),
        links: [
            {
                label: "Explore MCP servers",
                href: "https://enter.pollinations.ai/agents?view=mcp",
            },
        ],
        icon: McpIcon,
        color: "var(--polli-color-modality-video)",
        detail: McpServers,
    },
    {
        title: "Pollinations CLI",
        note: "For humans, AI agents and everything in between",
        chips: ["npx @pollinations/cli"],
        body: (
            <>
                <Em>Start with one of these tasks</Em>, then explore keys,
                models, usage and earnings.
            </>
        ),
        links: [
            {
                label: "Connect OpenCode",
                href: "https://github.com/pollinations/pollinations/blob/main/packages/polli-cli/TASKS.md#connect-opencode",
            },
            {
                label: "Generate an image",
                href: "https://github.com/pollinations/pollinations/blob/main/packages/polli-cli/TASKS.md#generate-an-image-from-the-terminal",
            },
        ],
        icon: TerminalIcon,
        color: "var(--polli-color-modality-text)",
    },
    {
        title: "Site hosting",
        chips: ["Free", "Static"],
        body: (
            <>
                <Em>Host a site for free</Em> at{" "}
                <span className="whitespace-nowrap">
                    your-name.pollinations.app
                </span>
                . Publish it from the CLI, SDK or an agent.
            </>
        ),
        links: [
            {
                label: "Visit pollinations.app",
                href: "https://pollinations.app",
            },
            {
                label: "Sites guide",
                href: "https://gen.pollinations.ai/docs/tag/sites",
            },
        ],
        icon: GlobeIcon,
        color: "var(--polli-color-modality-embedding)",
    },
    {
        title: "Pollinations Pay",
        body: (
            <>
                <Em>Users pay from their balance.</Em> They connect their
                Pollinations account and set a spending limit. You can opt into
                developer earnings.
            </>
        ),
        links: [
            {
                label: "Integration guide",
                href: "https://gen.pollinations.ai/docs/tag/pollinations-pay",
            },
        ],
        icon: WalletIcon,
    },
    {
        title: "Media storage",
        chips: ["Images", "Audio", "Video"],
        body: (
            <>
                <Em>Upload images, audio and video</Em> to get a link for model
                calls. Generated files get one too.
            </>
        ),
        links: [
            {
                label: "Storage guide",
                href: "https://gen.pollinations.ai/docs/tag/media-storage",
            },
        ],
        icon: CloudUploadIcon,
        color: "var(--polli-color-modality-image)",
    },
    {
        title: "Safety checks",
        chips: ["Privacy", "Secrets", "NSFW", "Prompt attacks"],
        body: (
            <>
                <Em>Remove personal data and keys</Em>, or{" "}
                <Em>block unsafe prompts</Em>, before they reach the model. Turn
                checks on per request.
            </>
        ),
        links: [
            {
                label: "Safety guide",
                href: "https://gen.pollinations.ai/docs/tag/safety",
            },
        ],
        icon: LockIcon,
        color: "var(--polli-color-modality-embedding)",
    },
];

/** Most-used kind first; counts and names come from the live catalog. */
const MODEL_KINDS: {
    label: string;
    icon: ComponentType<IconProps>;
    /** Catalog categories; the first one is the enter filter and the color. */
    categories: ModelCategory[];
}[] = [
    { label: "Image", icon: ImageIcon, categories: ["image"] },
    { label: "Text", icon: ChatIcon, categories: ["text", "decision"] },
    { label: "Audio", icon: AudioIcon, categories: ["audio", "realtime"] },
    { label: "Video & 3D", icon: VideoIcon, categories: ["video", "3d"] },
    { label: "Embeddings", icon: SearchIcon, categories: ["embedding"] },
];

const PUBLISH_FEATURES: Feature[] = [
    {
        title: "List your app",
        body: (
            <>
                Submit it for review to join the Apps catalog, then{" "}
                <Em>turn on earnings</Em>.
            </>
        ),
        links: [{ label: "Submit your app", href: LINKS.githubSubmitApp }],
        icon: AppIcon,
        color: modalityTextColor("video"),
        tint: modalityBgVar("video"),
    },
    {
        title: "Publish a model",
        body: (
            <>
                Connect your endpoint and <Em>set your price</Em>. Each call
                adds to your balance.
            </>
        ),
        links: [
            {
                label: "Add a model",
                href: "https://enter.pollinations.ai/my-models?tab=models",
            },
        ],
        icon: BeakerIcon,
        color: modalityTextColor("text"),
        tint: modalityBgVar("text"),
    },
    {
        title: "Publish an agent",
        body: (
            <>
                Add your agent to the catalog so <Em>anyone can call it</Em>.
            </>
        ),
        links: [
            {
                label: "Create an agent",
                href: "https://enter.pollinations.ai/my-models",
            },
        ],
        icon: RobotIcon,
        color: modalityTextColor("audio"),
        tint: modalityBgVar("audio"),
    },
];

function FeatureCard({
    feature,
    countLabel,
}: {
    feature: Feature;
    countLabel?: string;
}) {
    const Detail = feature.detail;

    return (
        <Surface
            variant="card"
            className="flex h-full flex-col gap-5 p-5 sm:p-6"
        >
            <div className="flex items-center gap-3">
                <IconTile
                    icon={feature.icon}
                    color={feature.color}
                    tone="paid"
                />
                <div className="flex min-w-0 flex-col gap-1">
                    <Heading as="h3" size="card">
                        {feature.title}
                    </Heading>
                    {feature.catalogCount || feature.note ? (
                        <Text
                            size="xs"
                            tone="muted"
                            className="min-h-4 tabular-nums"
                        >
                            {countLabel ?? feature.note}
                        </Text>
                    ) : null}
                </div>
            </div>

            {feature.chips ? (
                <ChipList names={feature.chips} color={feature.color} />
            ) : null}
            {Detail ? <Detail color={feature.color} /> : null}

            <Text size="sm">{feature.body}</Text>

            <div className="mt-auto flex flex-wrap gap-2">
                {feature.links.map((link) => (
                    <ExternalLinkButton
                        key={link.href}
                        href={link.href}
                        size="md"
                        intent="neutral"
                        icon={
                            link.href.startsWith(
                                "https://gen.pollinations.ai/docs",
                            ) ? (
                                <BookIcon
                                    aria-hidden="true"
                                    className="size-4 shrink-0"
                                />
                            ) : undefined
                        }
                        className="max-w-full whitespace-normal text-left"
                    >
                        {link.label}
                    </ExternalLinkButton>
                ))}
            </div>
        </Surface>
    );
}

const modelCategoryUrl = (category: ModelCategory) =>
    `https://enter.pollinations.ai/models?category=${category}`;

/**
 * The models section: one card per official kind, then one for the
 * community, with a link to each matching filter on Enter. Laid out like the
 * wallet's balance cards, tinted with the modality colors and the wallet's
 * gold. Counts and the two newest models are live.
 */
function Models() {
    const { data: stats } = usePlatformStats();
    const cards = [
        ...MODEL_KINDS.map(({ label, icon, categories }) => ({
            label,
            icon,
            href: modelCategoryUrl(categories[0]),
            categories,
            count: stats
                ? categories.reduce(
                      (sum, category) => sum + (stats.kinds[category] ?? 0),
                      0,
                  )
                : null,
            names: categories.flatMap(
                (category) => stats?.newest[category] ?? [],
            ),
            color: modalityTextColor(categories[0]),
            background: modalityBgVar(categories[0]),
        })),
        {
            label: "Community",
            icon: SproutIcon,
            href: "https://enter.pollinations.ai/models?q=source:community",
            categories: [],
            count: stats?.community ?? null,
            names: stats?.newest.community ?? [],
            // The wallet's Paid card colors: the brand gold, softened.
            color: "var(--polli-color-paid-deep)",
            background: "var(--polli-color-paid-pale)",
        },
    ];

    return (
        <FeatureGroup
            title="Models"
            description="From official providers and the community. Add yours too."
        >
            <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                {cards.map(
                    ({
                        label,
                        icon: Icon,
                        href,
                        categories,
                        count,
                        names,
                        color,
                        background,
                    }) => {
                        const content = (
                            <>
                                <span
                                    className="flex items-center gap-2"
                                    style={{ color }}
                                >
                                    <Icon
                                        aria-hidden="true"
                                        className="size-3.5 shrink-0"
                                    />
                                    <span className="font-bold text-sm uppercase tracking-wide">
                                        {label}
                                    </span>
                                </span>
                                <span
                                    className="mt-1 min-h-9 font-heading text-4xl leading-none tabular-nums sm:min-h-12 sm:text-5xl"
                                    style={{ color }}
                                >
                                    {count}
                                </span>
                                <Text size="sm" tone="muted" className="mt-1.5">
                                    {names.length > 0 ? (
                                        <>
                                            <span
                                                className="font-semibold"
                                                style={{ color }}
                                            >
                                                Latest:
                                            </span>{" "}
                                            {names.slice(0, 2).join(" · ")}
                                        </>
                                    ) : null}
                                </Text>
                            </>
                        );

                        return (
                            <li key={label}>
                                {categories.length > 1 ? (
                                    <Surface
                                        variant="card"
                                        className="flex h-full flex-col gap-0 p-3.5 sm:p-5"
                                        style={{ backgroundColor: background }}
                                    >
                                        {content}
                                        <div className="mt-auto flex flex-wrap gap-x-3 gap-y-1 pt-3">
                                            {categories.map((category) => (
                                                <InlineLink
                                                    key={category}
                                                    href={modelCategoryUrl(
                                                        category,
                                                    )}
                                                    size="sm"
                                                >
                                                    {category === "3d"
                                                        ? "3D"
                                                        : category
                                                              .charAt(0)
                                                              .toUpperCase() +
                                                          category.slice(1)}
                                                </InlineLink>
                                            ))}
                                        </div>
                                    </Surface>
                                ) : (
                                    <LinkCard
                                        href={href}
                                        surfaceClassName="gap-0 p-3.5 sm:p-5"
                                        tint={background}
                                    >
                                        {content}
                                    </LinkCard>
                                )}
                            </li>
                        );
                    },
                )}
            </ul>
            <ExternalLinkButton
                href="https://gen.pollinations.ai/docs"
                size="md"
                intent="neutral"
                icon={
                    <BookIcon aria-hidden="true" className="size-4 shrink-0" />
                }
                className="self-start"
            >
                Explore the API
            </ExternalLinkButton>
        </FeatureGroup>
    );
}

/** The hosted servers, live from gen. Nothing shows until they load. */
function McpServers({ color }: { color?: string }) {
    const { data: servers } = useMcpServers();
    if (servers.length === 0) return null;
    return <ChipList names={servers} color={color} />;
}

/** Labels in the card's icon colour: the icon tile's wash, darker text. */
function ChipList({ names, color }: { names: string[]; color?: string }) {
    return (
        <ul className="flex flex-wrap gap-2">
            {names.map((name) => (
                <li key={name}>
                    {color ? (
                        <Chip
                            size="md"
                            style={{
                                backgroundColor: `color-mix(in oklab, ${color} 14%, transparent)`,
                                color: `color-mix(in oklab, ${color} 60%, var(--polli-color-text-strong))`,
                            }}
                        >
                            {name}
                        </Chip>
                    ) : (
                        <PaidChip size="md">{name}</PaidChip>
                    )}
                </li>
            ))}
        </ul>
    );
}

/**
 * A publish card, a link like the Models cards: tinted, its icon in the
 * card's colour, the whole card clickable with its call to action on top.
 */
function PublishCard({ feature }: { feature: Feature }) {
    const Icon = feature.icon;
    const [link] = feature.links;

    return (
        <LinkCard
            href={link.href}
            tint={feature.tint}
            showIcon={false}
            surfaceClassName="gap-3 p-5 sm:p-6"
        >
            {/* The call to action and its arrow, top right. */}
            <div className="mb-1 flex items-start justify-between gap-2">
                <Icon
                    aria-hidden="true"
                    className="size-10 shrink-0"
                    style={{ color: feature.color }}
                />
                {/* Ink like a link, amber when the card is hovered. */}
                <span className="flex items-center gap-1 text-right text-sm font-semibold text-theme-text-strong transition-colors [a:hover_&]:text-theme-text-soft">
                    {link.label}
                    <ExternalLinkIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                    />
                </span>
            </div>
            <Heading as="h3" size="card">
                {feature.title}
            </Heading>
            <Text size="sm">{feature.body}</Text>
        </LinkCard>
    );
}

function FeatureGroup({
    title,
    description,
    children,
}: {
    title: string;
    description?: string;
    children: ReactNode;
}) {
    return (
        <section className="flex flex-col gap-5">
            <ContentHeader
                eyebrow={null}
                title={title}
                subtitle={description}
            />
            {children}
        </section>
    );
}

export function DevKit({ className }: { className?: string }) {
    const { data } = usePlatformStats();

    return (
        <section className={cn("flex flex-col gap-10", className)}>
            <Models />

            <FeatureGroup
                title="Pick the pieces you need."
                description="Agents, sandboxes and tools, plus site hosting, storage, billing and safety."
            >
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {BUILD_FEATURES.map((feature) => (
                        <FeatureCard
                            key={feature.title}
                            feature={feature}
                            countLabel={
                                data && feature.catalogCount === "agents"
                                    ? formatCount(data.agents)
                                    : undefined
                            }
                        />
                    ))}
                </div>
            </FeatureGroup>

            <FeatureGroup
                title="Put your model, agent or app in front of our users."
                description="You build it; we handle sign-in, billing and discovery. Publishing models and agents is in alpha and needs publisher access."
            >
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                    {PUBLISH_FEATURES.map((feature) => (
                        <PublishCard key={feature.title} feature={feature} />
                    ))}
                </div>
            </FeatureGroup>
        </section>
    );
}
