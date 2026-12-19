import { InlineLink, Section } from "@pollinations/ui";
import { genDocsUrl } from "../../config.ts";
import { LoadError, SectionContent } from "../layout/dashboard-loading.tsx";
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
    const { index, failed, retry } = useNewsIndex();
    // One shared fetch backs both sections, so one error and one
    // retry cover the page. The links stay within reach either way.
    if (failed) {
        return (
            <Section
                title="News"
                action={CHANGELOG_LINKS}
                actionClassName="ml-auto"
            >
                <LoadError onRetry={retry} paths={[]}>
                    Could not load updates and the changelog.
                </LoadError>
            </Section>
        );
    }
    return (
        <>
            <Section title="Updates" id="updates">
                <SectionContent loading={!index}>
                    <Updates items={index ? newsDaily(index) : []} />
                </SectionContent>
            </Section>
            <Section
                title="Changelog"
                id="changelog"
                action={CHANGELOG_LINKS}
                actionClassName="ml-auto"
            >
                <SectionContent loading={!index}>
                    <Changelog index={index} />
                </SectionContent>
            </Section>
        </>
    );
}
