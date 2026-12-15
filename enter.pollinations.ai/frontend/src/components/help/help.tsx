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
    const [toggledResult, setToggledResult] = useState(false);
    const hash = useRouterState({ select: (state) => state.location.hash });
    const navigate = useNavigate();
    const active = findHelpQuestion(hash);
    const clicked = useRef<string | null>(null);
    const searchBar = useRef<HTMLDivElement>(null);
    const results = query.trim() ? searchHelp(query) : undefined;

    function updateQuery(value: string) {
        setQuery(value);
        setToggledResult(false);
        // The mobile search stays available even at the bottom of the page.
        document.getElementById("faq")?.scrollIntoView();
    }

    function select(id: string) {
        if (results) setToggledResult(true);
        if (id === hash) return;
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
            const searchBottom =
                searchBar.current?.getBoundingClientRect().bottom ?? 0;
            if (
                target &&
                (!inline ||
                    target.getBoundingClientRect().top <
                        Math.max(0, searchBottom))
            ) {
                target.scrollIntoView({ block: "start" });
            }
        });
        return () => cancelAnimationFrame(frame);
    }, [hash, active]);

    function questionRow(item: HelpQuestion) {
        const id = item.anchors[0];
        // Automatically revealing a sole match shouldn't change browser history.
        const open =
            results && !toggledResult ? results.length === 1 : active === item;
        return (
            <HelpRow key={id} item={item} open={open} onSelect={select}>
                <Answer answer={item.answer} />
                {open && id === "how-much-does-a-generation-cost" && (
                    <PriceExamples />
                )}
            </HelpRow>
        );
    }

    const search = (
        <div
            ref={searchBar}
            className="flex items-center gap-3 max-lg:sticky max-lg:top-0 max-lg:z-20 max-lg:h-16 max-lg:bg-app-bg max-sm:px-4"
        >
            <div className="min-w-0 flex-1 max-lg:ml-(--menu-space)">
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
                {results.length} {results.length === 1 ? "result" : "results"}
            </Heading>
            {results.length ? (
                results.map(questionRow)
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
