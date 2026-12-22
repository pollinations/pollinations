import {
    AppIcon,
    BeakerIcon,
    Button,
    CodeIcon,
    ContentHeader,
    formatCount,
    GlobeIcon,
    Heading,
    InlineLink,
    RobotIcon,
    Surface,
    TerminalIcon,
    Text,
} from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import { ENTER_URL } from "../../config";
import { LINKS } from "../../copy/content/socialLinks";
import { useMcpServers, usePlatformStats } from "../../data/publicStats";
import { DOCS_URL, MODELS_URL } from "../site/links";

const tools = [
    {
        title: "Pollinations CLI",
        Icon: TerminalIcon,
        copy: (
            <>
                Find models, estimate costs and generate media. Start with{" "}
                <code>npx @pollinations/cli</code>.
            </>
        ),
        label: "Install the CLI",
        href: `${DOCS_URL}/tag/cli`,
    },
    {
        title: "Sandboxes",
        Icon: CodeIcon,
        copy: "Give yourself or your agent a Linux machine in the cloud. Connect over SSH or VS Code and pay with credits.",
        label: "Open Sandboxes",
        href: `${ENTER_URL}/sandboxes`,
    },
    {
        title: "Site hosting",
        Icon: GlobeIcon,
        copy: "Publish a static site for free at your-name.pollinations.app. AI usage is billed separately.",
        label: "Deploy a site",
        href: `${DOCS_URL}/tag/sites`,
    },
];

export function DevKit() {
    const { data } = usePlatformStats();
    const { data: servers } = useMcpServers();
    const official =
        data && Object.values(data.kinds).reduce((sum, n) => sum + n, 0);
    const catalog = [
        {
            title: "Models",
            Icon: BeakerIcon,
            color: "text-tier-deep",
            copy: "Call official and community models through the same API. Connect your own endpoint and set a price to earn credits.",
            links: (
                <>
                    <InlineLink href={MODELS_URL}>
                        {official
                            ? `${formatCount(official)} official models`
                            : "Official models"}
                    </InlineLink>
                    <InlineLink href={`${MODELS_URL}?q=source%3Acommunity`}>
                        {data?.community
                            ? `${formatCount(data.community)} community models`
                            : "Community models"}
                    </InlineLink>
                </>
            ),
            label: "Publish a model",
            href: `${DOCS_URL}/tag/publish-a-model`,
        },
        {
            title: "Agents",
            Icon: RobotIcon,
            color: "text-theme-text-soft",
            copy: (
                <>
                    Call community agents by name. Build yours with instructions
                    and tools, or write an <code>agent.ts</code> file. We host
                    both.
                </>
            ),
            links: (
                <>
                    <InlineLink href={`${ENTER_URL}/agents`}>
                        {data?.agents
                            ? `Explore ${formatCount(data.agents)} agents`
                            : "Explore agents"}
                    </InlineLink>
                    <InlineLink href={`${ENTER_URL}/agents?view=mcp`}>
                        {servers.length
                            ? `Explore ${servers.length} MCP servers`
                            : "Explore MCP servers"}
                    </InlineLink>
                </>
            ),
            label: "Publish an agent",
            href: `${DOCS_URL}/tag/publish-an-agent`,
        },
        {
            title: "Apps",
            Icon: AppIcon,
            color: "text-paid-deep",
            copy: "Explore community apps or submit yours for review. With Pollinations Pay, you can opt in to earn credits on eligible usage.",
            links: (
                <>
                    <InlineLink as={Link} to="/apps">
                        Browse apps
                    </InlineLink>
                    <InlineLink
                        href={`${ENTER_URL}/help#how-do-i-earn-from-my-app-or-from-a-model-i-publish`}
                    >
                        How earnings work
                    </InlineLink>
                </>
            ),
            label: "Submit your app",
            href: LINKS.githubSubmitApp,
        },
    ];
    return (
        <>
            <section className="flex flex-col gap-6">
                <ContentHeader
                    eyebrow="Community catalog"
                    title="Use what others built. Share your own."
                    subtitle="Start with a private model or agent. You need publisher access to list either publicly. Apps go through a separate review."
                    className="[&_h2]:text-balance"
                />
                <div className="grid gap-4 md:grid-cols-3">
                    {catalog.map(
                        ({ title, Icon, color, copy, links, label, href }) => (
                            <Surface
                                key={title}
                                variant="card"
                                className="flex flex-col items-start gap-3 p-5 lg:p-6"
                            >
                                <Icon
                                    className={`size-7 ${color}`}
                                    aria-hidden="true"
                                />
                                <Heading as="h3" size="card">
                                    {title}
                                </Heading>
                                <Text size="sm">{copy}</Text>
                                <div className="mt-auto flex flex-col items-start gap-3 pt-2 text-sm">
                                    {links}
                                </div>
                                <Button
                                    as="a"
                                    intent="brand"
                                    className="mt-2 min-h-11"
                                    href={href}
                                >
                                    {label}
                                </Button>
                            </Surface>
                        ),
                    )}
                </div>
                <InlineLink
                    href={`${ENTER_URL}/my-models`}
                    className="w-fit self-center"
                    size="sm"
                >
                    Manage your model and agent listings
                </InlineLink>
            </section>
            <section className="flex flex-col gap-6">
                <ContentHeader
                    eyebrow="Developer tools"
                    title="From your terminal to a live app."
                    subtitle="Use the OpenAI-compatible API with your existing tools. You can also build with realtime audio, embeddings and 3D models."
                    action={
                        <InlineLink href={`${DOCS_URL}/tag/quick-start`}>
                            API quick start
                        </InlineLink>
                    }
                />
                <div className="grid gap-6 md:grid-cols-3">
                    {tools.map(({ title, Icon, copy, label, href }) => (
                        <div
                            key={href}
                            className="flex flex-col items-start gap-2"
                        >
                            <Heading
                                as="h3"
                                size="card"
                                className="flex items-center gap-2"
                            >
                                <Icon
                                    aria-hidden="true"
                                    className="size-5 shrink-0"
                                />
                                {title}
                            </Heading>
                            <Text size="sm" className="wrap-anywhere">
                                {copy}
                            </Text>
                            <InlineLink
                                href={href}
                                size="sm"
                                className="mt-auto pt-2"
                            >
                                {label}
                            </InlineLink>
                        </div>
                    ))}
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-3 border-t border-theme-border pt-5 text-sm">
                    <InlineLink href={`${DOCS_URL}/tag/coding-harnesses`}>
                        Connect your editor
                    </InlineLink>
                    <InlineLink href={`${DOCS_URL}/tag/sandboxes`}>
                        Sandbox guide
                    </InlineLink>
                    <InlineLink href={`${DOCS_URL}/tag/media-storage`}>
                        Media storage
                    </InlineLink>
                    <InlineLink href={`${DOCS_URL}/tag/mcp-servers`}>
                        MCP guide
                    </InlineLink>
                    <Text size="sm">
                        <InlineLink href={`${DOCS_URL}/tag/safety`}>
                            Safety checks
                        </InlineLink>{" "}
                        can redact personal data or block prompts containing
                        secrets or harmful content. Enable them per request or
                        require them on your model or agent. Callers pay per
                        started 1,000 characters.
                    </Text>
                </div>
            </section>
        </>
    );
}
