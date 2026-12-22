import {
    ArrowRightIcon,
    Button,
    DiscordIcon,
    Eyebrow,
    formatCount,
    GitHubIcon,
    LiveDot,
} from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import { useDiscordPresence, useRepoStars } from "../../data/community";
import { useRequestsLastHour } from "../../data/publicStats";
import { SOCIAL } from "../site/links";

export function StartBuilding() {
    const { data: stars } = useRepoStars();
    const { data: online } = useDiscordPresence({ refreshMs: 300_000 });
    const { data: requests } = useRequestsLastHour();
    return (
        <section className="relative z-10 -mb-8 flex flex-col items-center gap-4 text-center sm:-mb-16">
            <Eyebrow>Open source · OpenAI-compatible</Eyebrow>
            <h2 className="font-subheading text-3xl text-theme-text-strong sm:text-4xl">
                Built in the open.
            </h2>
            <p>
                Share your work, meet other builders or earn credits through
                Quests.
            </p>
            <div className="flex flex-wrap justify-center gap-3">
                <Button as={Link} to="/community" className="min-h-11 gap-2">
                    Get involved{" "}
                    <ArrowRightIcon className="size-4" aria-hidden="true" />
                </Button>
                <Button
                    as="a"
                    intent="brand"
                    href={SOCIAL[0].href}
                    icon={<GitHubIcon className="size-4" aria-hidden="true" />}
                    className="min-h-11"
                >
                    GitHub{stars !== null && ` · ${formatCount(stars)} stars`}
                </Button>
                <Button
                    as="a"
                    intent="brand"
                    href={SOCIAL[1].href}
                    icon={<DiscordIcon className="size-4" aria-hidden="true" />}
                    className="min-h-11"
                >
                    Discord
                    {online !== null && ` · ${formatCount(online)} online`}
                </Button>
            </div>
            {requests !== null && (
                <span className="inline-flex items-center gap-2 text-sm text-theme-text-muted">
                    <LiveDot />
                    {requests.toLocaleString()} successful API requests in the
                    last hour
                </span>
            )}
        </section>
    );
}
