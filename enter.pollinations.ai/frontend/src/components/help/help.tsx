import { Heading, InlineLink, Surface } from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { memo, useEffect, useRef, useState } from "react";
import { genDocsUrl } from "../../config.ts";
import { CatalogSearchInput } from "../catalog-search-input.tsx";
import { PriceExamples } from "../models/price-examples.tsx";
import styles from "./help.module.css";
import { HelpContacts, HelpLayout, HelpRow } from "./help-layout.tsx";
import {
    findHelpQuestion,
    type HelpQuestion,
    helpSections,
    searchHelp,
} from "./help-topics.ts";

const Answer = memo(function Answer({ answer }: { answer: string }) {
    return (
        <Markdown className={styles.answer}>
            {answer.replaceAll(
                "https://gen.pollinations.ai/docs",
                genDocsUrl(),
            )}
        </Markdown>
    );
});

export function Help() {
    const [query, setQuery] = useState("");
    const hash = useRouterState({ select: (state) => state.location.hash });
    const navigate = useNavigate();
    const active = findHelpQuestion(hash);
    const clicked = useRef<string | null>(null);
    const results = query.trim() ? searchHelp(query) : undefined;

    function updateQuery(value: string) {
        setQuery(value);
        // The mobile search stays available even at the bottom of the page.
        const top = document.getElementById("faq");
        if (top && top.getBoundingClientRect().top < 0) top.scrollIntoView();
    }

    function select(id: string) {
        clicked.current = id;
        void navigate({
            to: "/help",
            hash: id,
            resetScroll: false,
            hashScrollIntoView: false,
        });
    }

    useEffect(() => {
        const inline = clicked.current === hash;
        clicked.current = null;
        if (!inline) setQuery("");
        const id = active?.anchors[0] ?? hash;
        if (!id) return;
        const frame = requestAnimationFrame(() => {
            const target = document.getElementById(id);
            if (
                target &&
                (!inline || target.getBoundingClientRect().top < 72)
            ) {
                target.scrollIntoView({ block: "start" });
            }
        });
        return () => cancelAnimationFrame(frame);
    }, [hash, active]);

    function questionRow(item: HelpQuestion, preview?: string) {
        const id = item.anchors[0];
        const open = active?.anchors[0] === id;
        return (
            <HelpRow
                key={id}
                item={item}
                open={open}
                preview={preview}
                onSelect={select}
            >
                <Answer answer={item.answer} />
                {open && id === "how-much-does-a-generation-cost" && (
                    <PriceExamples />
                )}
            </HelpRow>
        );
    }

    const search = (
        <div className="flex items-center gap-3 max-lg:fixed max-lg:inset-x-3 max-lg:top-0 max-lg:z-20 max-lg:h-16 max-lg:pl-13">
            <div className="min-w-0 flex-1">
                <CatalogSearchInput
                    label="Search help"
                    value={query}
                    onChange={updateQuery}
                />
            </div>
            {query && (
                <InlineLink
                    as="button"
                    type="button"
                    size="sm"
                    onClick={() => updateQuery("")}
                >
                    Clear
                </InlineLink>
            )}
        </div>
    );
    const matches = results && (
        <Surface variant="panel" as="section" className="flex flex-col gap-2">
            <Heading as="h2" size="section" className="mb-2" aria-live="polite">
                {results.length ? "Search results" : "No results"}
            </Heading>
            {results.length ? (
                results.map((item) => questionRow(item, item.preview))
            ) : (
                <p>
                    Try a shorter search or{" "}
                    <InlineLink
                        as="button"
                        type="button"
                        onClick={() => updateQuery("")}
                    >
                        browse all topics
                    </InlineLink>
                    .
                </p>
            )}
        </Surface>
    );
    return (
        <>
            <HelpLayout
                sections={helpSections}
                search={search}
                results={matches}
                questionRow={questionRow}
            />
            {!results?.length && <HelpContacts />}
        </>
    );
}
