import {
    Alert,
    Button,
    OutageNotice,
    RefreshIcon,
    Section,
    Skeleton,
    useOnline,
} from "@pollinations/ui";
import { useState } from "react";
import {
    useOutage,
    useOutageRetry,
    useRequestTimeout,
} from "../../lib/outage.ts";

/**
 * The one sign that content is loading: quiet pulsing blocks about the size of
 * what replaces them (`className` sets the size, `count` how many a list
 * shows), so nothing jumps. Keep headings, tabs and controls outside it.
 * Actions use Button's `loading`; work behind visible content, LoadingStatus.
 */
export function CardLoading({
    className,
    count = 1,
}: {
    className: string;
    count?: number;
}) {
    return (
        <output className="flex flex-col gap-3">
            {Array.from({ length: count }, (_, index) => (
                <Skeleton key={index} className={className} />
            ))}
            <span className="sr-only">Loading…</span>
        </output>
    );
}

/** A page's cards before its code or the session is there: title and height. */
export type PageCard = readonly [title: string, className: string];

export function PageLoading({ cards }: { cards: readonly PageCard[] }) {
    return cards.map(([title, className]) => (
        <Section key={title} title={title}>
            <CardLoading className={className} />
        </Section>
    ));
}

/**
 * A failed load: the outage notice when one of `paths` (the requests behind
 * it) failed with a 5xx or no response, else `children`.
 */
export function LoadError({
    children,
    onRetry,
    paths,
}: {
    children: string;
    onRetry?: () => unknown;
    /** Without paths, any failed Enter or gen call counts. */
    paths?: readonly string[];
}) {
    const [retrying, setRetrying] = useState(false);
    const outage = useOutage(paths);
    const timeout = useRequestTimeout(paths);
    const online = useOnline();
    useOutageRetry(outage, paths?.join(" ") ?? "page", onRetry);

    async function retry() {
        if (!onRetry || retrying) return;
        setRetrying(true);
        try {
            await onRetry();
        } catch {
            // Keep the existing error visible if the retry also fails.
        } finally {
            setRetrying(false);
        }
    }

    if (outage && (!timeout || !online))
        return <OutageNotice retrying={Boolean(onRetry)} />;

    return (
        <Alert intent="danger">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <span>
                    {timeout
                        ? `This data took too long to load.${onRetry ? " Retrying automatically, or try again now." : " Please try again."}`
                        : children}
                </span>
                {onRetry && (
                    <Button
                        intent="neutral"
                        icon={<RefreshIcon />}
                        onClick={retry}
                        loading={retrying}
                    >
                        {retrying ? "Retrying…" : "Try again"}
                    </Button>
                )}
            </div>
        </Alert>
    );
}
