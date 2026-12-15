import { InlineLink, Section, TabButton } from "@pollinations/ui";
import { type FC, type ReactNode, useState } from "react";
import { genDocsUrl } from "../../config.ts";
import { FAQ } from "./faq.tsx";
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

type Tab = { label: string; links?: ReactNode; panel: ReactNode };

export const NewsFaq: FC = () => {
    // Fetched on load, so the index tabs are ready when opened.
    const index = useNewsIndex();
    const tabs: Tab[] = [
        {
            label: "Updates",
            panel: <Updates items={index ? newsDaily(index) : []} />,
        },
        {
            label: "Changelog",
            links: CHANGELOG_LINKS,
            panel: <Changelog index={index} />,
        },
    ];
    const [active, setActive] = useState(tabs[0].label);
    const tab = tabs.find(({ label }) => label === active) ?? tabs[0];
    return (
        <>
            <Section
                title="News"
                framed
                action={tab.links}
                actionClassName="ml-auto"
            >
                <fieldset
                    className="flex min-w-0 flex-wrap gap-1.5"
                    aria-label="News type"
                >
                    {tabs.map(({ label }) => (
                        <TabButton
                            key={label}
                            active={label === tab.label}
                            onClick={() => setActive(label)}
                        >
                            {label}
                        </TabButton>
                    ))}
                </fieldset>
                {tab.panel}
            </Section>
            <Section title="FAQ" id="faq">
                <FAQ showTitle={false} />
            </Section>
        </>
    );
};
