import {
    ArrowRightIcon,
    Button,
    CodeBlock,
    CodeIcon,
    Eyebrow,
    Heading,
    InlineLink,
    SparklesIcon,
    Surface,
    TabButton,
    VideoIcon,
} from "@pollinations/ui";
import { useState } from "react";
import { DOCS_URL } from "../site/links";
import {
    examples,
    featuredVideo,
    type HomePrice,
    videoSearch,
} from "./examples";

export function FeaturedVideo({
    price,
    className,
}: {
    price?: HomePrice;
    className: string;
}) {
    const [expanded, setExpanded] = useState(false);
    const [language, setLanguage] = useState<keyof typeof examples>("cURL");
    return (
        <section
            id="featured-model"
            aria-labelledby="featured-title"
            className={`scroll-mt-24 ${className}`}
        >
            <Surface
                variant="card"
                className="grid items-center gap-5 p-3 sm:p-4 md:grid-cols-[51%_1fr] lg:gap-9 lg:p-5"
            >
                <figure className="relative min-w-0 overflow-hidden rounded-xl">
                    <video
                        className="aspect-video w-full object-cover md:min-h-56"
                        muted
                        playsInline
                        loop
                        controls
                        autoPlay={
                            !window.matchMedia(
                                "(prefers-reduced-motion: reduce)",
                            ).matches
                        }
                        poster="/art/bee-flight.webp"
                        aria-label="Animated concept of a pixel-art bee flying through a greenhouse at sunset"
                        src="/art/bee-flight.webm"
                    >
                        <track kind="captions" />
                    </video>
                    <figcaption className="pointer-events-none absolute top-3 left-3 rounded-full bg-[#16120ecc] px-2.5 py-1 text-xs font-medium text-[#fffdf8]">
                        Concept preview
                    </figcaption>
                </figure>
                <div className="flex min-w-0 flex-col items-start gap-3 px-1 pb-1 md:px-0 md:py-1 lg:pr-5">
                    <Eyebrow className="flex items-center gap-2">
                        <SparklesIcon aria-hidden="true" className="size-4" />
                        Text to video
                    </Eyebrow>
                    <Heading
                        id="featured-title"
                        as="h2"
                        className="font-subheading! text-3xl! leading-tight! lg:text-[2.6rem]!"
                    >
                        Meet {featuredVideo.title}
                    </Heading>
                    <p className="text-pretty leading-relaxed lg:text-lg">
                        “{featuredVideo.prompt}”
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums min-[375px]:max-md:text-sm min-[880px]:gap-x-3 min-[880px]:text-sm">
                        <span className="inline-flex items-center gap-1.5">
                            <VideoIcon aria-hidden="true" className="size-4" />
                            {featuredVideo.duration}s · 480p
                        </span>
                        {price && (
                            <>
                                <strong className="border-x border-theme-border px-2 font-semibold min-[880px]:px-3 text-theme-text-strong">
                                    {price.cost} per clip
                                </strong>
                                <span className="text-theme-text-muted">
                                    {price.eligibility}
                                </span>
                            </>
                        )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
                        <Button
                            as="a"
                            href={`/play?${new URLSearchParams(videoSearch)}`}
                            className="min-h-11 gap-2"
                        >
                            Try {featuredVideo.title}
                            <ArrowRightIcon
                                className="size-4"
                                aria-hidden="true"
                            />
                        </Button>
                        <button
                            type="button"
                            className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-sm text-sm font-semibold text-theme-text-strong hover:underline"
                            aria-expanded={expanded}
                            aria-controls="example-code"
                            onClick={() => setExpanded(!expanded)}
                        >
                            <CodeIcon className="size-4" aria-hidden="true" />
                            {expanded ? "Hide code" : "View code"}
                        </button>
                    </div>
                </div>
                <div
                    id="example-code"
                    className="min-w-0 space-y-3 md:col-span-2"
                    hidden={!expanded}
                >
                    <div className="flex flex-wrap items-center gap-1">
                        {(
                            Object.keys(examples) as (keyof typeof examples)[]
                        ).map((lang) => (
                            <TabButton
                                key={lang}
                                active={lang === language}
                                size="sm"
                                onClick={() => setLanguage(lang)}
                            >
                                {lang}
                            </TabButton>
                        ))}
                    </div>
                    <CodeBlock code={examples[language]} language={language} />
                    <div className="flex flex-wrap justify-between gap-2 text-sm">
                        {language === "CLI" ? (
                            <InlineLink href={`${DOCS_URL}/tag/cli`}>
                                Set up the CLI
                            </InlineLink>
                        ) : (
                            <span>Use a server-side key with paid credit.</span>
                        )}
                        <InlineLink href={`${DOCS_URL}/tag/video`}>
                            Video API docs
                        </InlineLink>
                    </div>
                </div>
            </Surface>
        </section>
    );
}
