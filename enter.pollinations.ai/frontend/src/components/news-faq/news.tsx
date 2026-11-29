import { Heading, InlineLink, Section } from "@pollinations/ui";
import { Changelog, Updates } from "./news-banner.tsx";
import { newsDaily, useNewsIndex } from "./news-index.ts";

const CHANGELOG_LINKS = (
    <div className="flex gap-4">
        <InlineLink href="/models" size="sm">
            Browse models
        </InlineLink>
        <InlineLink href="https://gen.pollinations.ai/docs" size="sm">
            API docs
        </InlineLink>
    </div>
);

export function News() {
    const index = useNewsIndex();
    return (
        <>
            <Heading as="h1" size="section" className="px-4 sm:px-1">
                News
            </Heading>
            <Section title="Updates" id="updates">
                <Updates items={index ? newsDaily(index) : []} />
            </Section>
            <Section
                title="Changelog"
                id="changelog"
                action={CHANGELOG_LINKS}
                actionClassName="ml-auto"
            >
                <Changelog index={index} />
            </Section>
        </>
    );
}
