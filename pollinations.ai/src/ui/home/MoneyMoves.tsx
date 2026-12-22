import {
    ContentHeader,
    ImageIcon,
    InlineLink,
    Surface,
    VideoIcon,
} from "@pollinations/ui";
import { useArt } from "../../art";
import { ENTER_URL } from "../../config";
import { MODELS_URL } from "../site/links";
import { featuredVideo, type HomePrice } from "./examples";

export function MoneyMoves({ prices }: { prices: HomePrice[] }) {
    const scene = useArt("home", "quests");
    return (
        <Surface
            variant="card"
            className="relative flex flex-col overflow-hidden p-5 sm:p-8 lg:justify-center"
        >
            <div className="relative z-10 flex flex-col items-start gap-5 lg:max-w-[50%]">
                <ContentHeader
                    eyebrow="Models & pricing"
                    title="Pay as you go."
                    subtitle={
                        <>
                            Top up your wallet or earn credit through{" "}
                            <InlineLink href={`${ENTER_URL}/quests`}>
                                Quests
                            </InlineLink>
                            . Use it in the Playground, through the API and in
                            apps with Pollinations Pay.
                        </>
                    }
                />
                {prices.length > 0 && (
                    <ul className="w-full divide-y divide-theme-border">
                        {prices.map(
                            ({ id, title, category, cost, eligibility }) => {
                                const video = category === "video";
                                const Icon = video ? VideoIcon : ImageIcon;
                                return (
                                    <li key={id}>
                                        <a
                                            className="group flex items-center gap-3 py-3 text-sm font-semibold text-theme-text-strong"
                                            href={`${MODELS_URL}?${new URLSearchParams({ category, q: id })}`}
                                        >
                                            <Icon
                                                className="hidden size-5 shrink-0 text-theme-text-soft sm:block"
                                                aria-hidden="true"
                                            />
                                            <span className="group-hover:underline">
                                                {title}
                                                <span className="block text-xs font-normal text-theme-text-muted">
                                                    {video
                                                        ? "Text to video"
                                                        : "Image"}
                                                </span>
                                            </span>
                                            <span className="ml-auto shrink-0 text-right tabular-nums">
                                                {cost} /{" "}
                                                {video
                                                    ? `${featuredVideo.duration}s clip`
                                                    : "image"}
                                                <span className="block text-xs font-normal text-theme-text-muted">
                                                    {eligibility}
                                                </span>
                                            </span>
                                        </a>
                                    </li>
                                );
                            },
                        )}
                    </ul>
                )}
                <InlineLink href={MODELS_URL}>
                    See all models and prices
                </InlineLink>
            </div>
            <img
                src={scene.src}
                srcSet={scene.srcSet}
                sizes="(min-width: 1024px) 640px, 100vw"
                alt=""
                aria-hidden="true"
                width={2048}
                height={1024}
                loading="lazy"
                decoding="async"
                className="first-call-scene pointer-events-none -mx-5 -mb-5 h-auto w-[calc(100%+2.5rem)] max-w-none select-none sm:-mx-8 sm:-mb-8 sm:w-[calc(100%+4rem)] lg:absolute lg:right-0 lg:bottom-0 lg:m-0 lg:w-[56%]"
            />
        </Surface>
    );
}
