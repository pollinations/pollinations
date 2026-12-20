import { ArrowRightIcon, Button, KeyIcon, SproutIcon } from "@pollinations/ui";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ENTER_URL } from "../config";
import { usePublicModels } from "../data/publicStats";
import { routeHead } from "../routeMeta";
import { DevKit } from "../ui/home/DevKit";
import { featuredVideo, homePrices } from "../ui/home/examples";
import { FeaturedVideo } from "../ui/home/FeaturedVideo";
import { LiveApps } from "../ui/home/LiveApps";
import { MoneyMoves } from "../ui/home/MoneyMoves";
import { PollinationsPay } from "../ui/home/PollinationsPay";
import { StartBuilding } from "../ui/home/StartBuilding";
import { BottomScene } from "../ui/site/BottomScene";
import { HeroScene, postHeroSpacingClassName } from "../ui/site/HeroScene";

export const Route = createFileRoute("/")({
    head: () => routeHead("/"),
    component: HelloPage,
});

function HelloPage() {
    const { data: catalog } = usePublicModels();
    const prices = homePrices(catalog ?? []);
    const video = prices.find((price) => price.id === featuredVideo.model);
    const showLaunch = featuredVideo.promoted && (!catalog || Boolean(video));

    return (
        <>
            <HeroScene page="home">
                {showLaunch && (
                    <a
                        href="#featured-model"
                        className="group flex min-h-9 w-fit items-center gap-2 rounded-full border border-theme-fill/50 bg-theme-fill/10 py-1 pr-3 pl-1 text-[13px] font-semibold text-theme-text-strong hover:bg-theme-fill/20 focus-visible:outline-2 focus-visible:outline-offset-4 lg:text-sm"
                    >
                        <span className="rounded-full bg-theme-fill px-2.5 py-1 text-[11px] leading-4 font-bold tracking-wider text-theme-on-fill uppercase">
                            New
                        </span>
                        Make videos with {featuredVideo.title}
                        <ArrowRightIcon
                            className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
                            aria-hidden="true"
                        />
                    </a>
                )}
                <h1
                    tabIndex={-1}
                    className="font-heading text-[clamp(2rem,10vw,3.8rem)] leading-[1.035] text-theme-text-strong [word-spacing:.085em] sm:w-max sm:text-[clamp(2.125rem,calc(6.5vw_-_0.625rem),4.5rem)]"
                >
                    Build AI apps
                    <br />
                    with one API.
                </h1>
                <p className="max-w-lg text-base leading-relaxed lg:text-lg">
                    Generate text, images, video and audio. Cover usage yourself
                    or let users spend from their own wallet with{" "}
                    <a
                        href="#pollinations-pay"
                        className="font-semibold whitespace-nowrap text-theme-text-strong underline decoration-theme-text-muted/50 underline-offset-4 hover:decoration-current"
                    >
                        Pollinations Pay
                    </a>
                    .
                </p>
                <div className="flex flex-wrap gap-2 lg:gap-3">
                    <Button
                        as={Link}
                        to="/play"
                        size="lg"
                        className="gap-2 max-lg:px-3! max-lg:text-sm!"
                    >
                        Playground{" "}
                        <ArrowRightIcon aria-hidden="true" className="size-4" />
                    </Button>
                    <Button
                        as="a"
                        href={`${ENTER_URL}/keys`}
                        size="lg"
                        intent="brand"
                        icon={<KeyIcon aria-hidden="true" className="size-4" />}
                        className="max-lg:px-3! max-lg:text-sm!"
                    >
                        Get an API key
                    </Button>
                </div>
                <a
                    href={`${ENTER_URL}/help#where-should-i-start`}
                    className="-mt-2 inline-flex w-fit items-center gap-2 text-sm text-theme-text-muted hover:underline"
                >
                    <SproutIcon
                        className="size-4 text-tier-deep"
                        aria-hidden="true"
                    />
                    Get $0.25 in Quest credit with your first key.
                </a>
            </HeroScene>
            {showLaunch && (
                <FeaturedVideo
                    price={video}
                    className={postHeroSpacingClassName}
                />
            )}
            <PollinationsPay />
            <MoneyMoves prices={prices} />
            <DevKit />
            <LiveApps />
            <StartBuilding />
            <BottomScene page="home" />
        </>
    );
}
