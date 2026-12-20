import {
    Button,
    ContentHeader,
    InlineLink,
    WalletIcon,
} from "@pollinations/ui";
import { DOCS_URL } from "../site/links";

const shiver = "https://tojievfk.github.io/shiver-reels/";

export function PollinationsPay() {
    return (
        <section
            id="pollinations-pay"
            className="grid scroll-mt-24 items-center gap-6 md:grid-cols-2 md:gap-9 lg:gap-14"
        >
            <div className="flex flex-col items-start gap-4">
                <ContentHeader
                    eyebrow={
                        <span className="inline-flex items-center gap-2">
                            <WalletIcon className="size-5" aria-hidden="true" />
                            Pollinations Pay
                        </span>
                    }
                    title="Let users pay for their own AI."
                    subtitle="Add a Connect button to your app. Users sign in with Pollinations, choose a budget and pay from their own wallet. They can revoke access at any time."
                    className="[&_h2]:text-balance"
                />
                <p className="leading-relaxed">
                    In Shiver Reels, one idea becomes a 30-second story. The
                    same wallet pays for the script, illustrations and
                    narration.
                </p>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                    <Button
                        as="a"
                        href={`${DOCS_URL}/tag/pollinations-pay`}
                        intent="brand"
                        className="min-h-11"
                    >
                        Add Pollinations Pay
                    </Button>
                    <InlineLink href="/apps?pollen=true" size="sm">
                        See apps using Pay
                    </InlineLink>
                </div>
            </div>
            <figure className="min-w-0">
                <a
                    href={shiver}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block overflow-hidden rounded-card hover:opacity-90"
                >
                    <img
                        alt="Shiver Reels story editor with a Pollinations Connect button and an illustrated elevator scene"
                        width={1280}
                        height={720}
                        loading="lazy"
                        decoding="async"
                        src="https://media.pollinations.ai/e13042c2-2c68-4df5-957a-e4f5cf40ade3"
                        className="aspect-video w-full object-cover"
                    />
                </a>
                <figcaption className="mt-3 flex flex-wrap justify-between gap-2 text-sm text-theme-text-muted">
                    <span>Shiver Reels by @tojievfk</span>
                    <InlineLink href={shiver}>Open app</InlineLink>
                </figcaption>
            </figure>
        </section>
    );
}
