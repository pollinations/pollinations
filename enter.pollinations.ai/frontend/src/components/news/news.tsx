import { InlineLink, Section } from "@pollinations/ui";
import { genDocsUrl } from "../../config.ts";
import { Changelog, Updates } from "./news-banner.tsx";
import { newsDaily, useNewsIndex } from "./news-index.ts";

const CHANGELOG_LINKS = (
    <div className="flex gap-4">
        <InlineLink href="/models" size="sm">
            Browse models
        </InlineLink>
        <InlineLink href={genDocsUrl()} size="sm">
            API docs
        </InlineLink>
    </div>
);

export function News() {
    const index = useNewsIndex();
    return (
        <>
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
