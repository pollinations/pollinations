import { InlineLink, Section } from "@pollinations/ui";
import { genDocsUrl } from "../../config.ts";
import { CardLoading, LoadError } from "../layout/dashboard-loading.tsx";
import { Changelog, Updates } from "./news-banner.tsx";
import { NEWS_INDEX_URL, newsDaily, useNewsIndex } from "./news-index.ts";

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
    const error = failed && (
        <LoadError onRetry={retry} paths={[NEWS_INDEX_URL]}>
            Couldn’t load the news.
        </LoadError>
    );
    return (
        <>
            <Section title="Updates" id="updates">
                {index ? (
                    <Updates items={newsDaily(index)} />
                ) : (
                    error || <CardLoading className="h-55" count={5} />
                )}
            </Section>
            <Section
                title="Changelog"
                id="changelog"
                action={CHANGELOG_LINKS}
                actionClassName="ml-auto"
            >
                {index ? (
                    <Changelog index={index} />
                ) : (
                    error || <CardLoading className="h-40" count={5} />
                )}
            </Section>
        </>
    );
}
