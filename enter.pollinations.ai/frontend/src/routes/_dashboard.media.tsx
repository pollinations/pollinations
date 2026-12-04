import {
    Button,
    ClockIcon,
    ExternalLinkButton,
    EyeIcon,
    InlineLink,
    Section,
    Surface,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeaderCell,
    TableRow,
} from "@pollinations/ui";
import type {
    MediaLibraryItem,
    MediaLibraryPage,
} from "@shared/media-library.ts";
import {
    DEFAULT_R2_TTL_REFRESH_AGE_MS,
    R2_LIFECYCLE_TTL_MS,
} from "@shared/r2-storage.ts";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { apiClient } from "../api.ts";
import {
    CardLoading,
    LoadError,
} from "../components/layout/dashboard-loading.tsx";

import { Footnotes } from "../components/pollen/pollen-balance.tsx";

export const Route = createFileRoute("/_dashboard/media")({
    beforeLoad: ({ context, location }) => {
        if (!context.user && !context.sessionUnavailable) {
            throw redirect({ to: "/sign-in", search: { next: location.href } });
        }
    },
    component: MediaPage,
});

const DAY_MS = 86_400_000;
const dateFormat = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
});
const mediaPaths = ["/api/account/media"];

function MediaPage() {
    const { user } = Route.useRouteContext();
    return user ? <MediaLibrary key={user.id} /> : null;
}

function MediaLibrary() {
    const [cursors, setCursors] = useState<string[]>([]);
    const cursor = cursors.at(-1);
    return (
        <Section title="Media">
            <MediaResults
                key={cursor ?? ""}
                cursor={cursor}
                previous={() => setCursors((pages) => pages.slice(0, -1))}
                next={(token) => setCursors((pages) => [...pages, token])}
            />
            <Footnotes>
                <p className="flex items-start gap-1.5">
                    <ClockIcon
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                        Files are stored for 30 days. A cached file may have
                        less time left. When 15 days or less remain, choose
                        Extend to keep the file for up to 30 days from that
                        point.
                    </span>
                </p>
                <p className="flex items-start gap-1.5">
                    <EyeIcon
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                        Your list is private. Anyone with a file’s link can view
                        it.
                    </span>
                </p>
            </Footnotes>
        </Section>
    );
}

function MediaResults({
    cursor,
    previous,
    next,
}: {
    cursor?: string;
    previous: () => void;
    next: (cursor: string) => void;
}) {
    const [page, setPage] = useState<MediaLibraryPage | null>(null);
    const [failure, setFailure] = useState<"signed-out" | "load" | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [extending, setExtending] = useState<string | null>(null);
    const [message, setMessage] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        setFailure(null);
        async function load() {
            const response = await apiClient.account.media.$get(
                { query: { cursor, limit: "25" } },
                { init: { signal: controller.signal } },
            );
            if (controller.signal.aborted) return;
            if (response.status === 401) {
                setFailure("signed-out");
                return;
            }
            if (!response.ok) throw new Error();
            const data = await response.json();
            if (!controller.signal.aborted) setPage(data);
        }
        void load().catch(() => {
            if (!controller.signal.aborted) setFailure("load");
        });
        return () => controller.abort();
    }, [cursor, attempt]);

    async function extend(item: MediaLibraryItem) {
        setExtending(item.id);
        setMessage("");
        try {
            const response = await apiClient.account.media[":id"].extend.$post({
                param: { id: item.id },
                json: { storedAt: item.storedAt },
            });
            if (response.status === 401) {
                setFailure("signed-out");
                return;
            }
            if (response.status === 404) {
                setPage(
                    (p) =>
                        p && {
                            ...p,
                            items: p.items.filter((row) => row.id !== item.id),
                        },
                );
                setMessage("This file is no longer available.");
                return;
            }
            if (!response.ok) throw new Error();
            const { expiresAt } = await response.json();
            setPage(
                (p) =>
                    p && {
                        ...p,
                        items: p.items.map((row) =>
                            row.id === item.id ? { ...row, expiresAt } : row,
                        ),
                    },
            );
            setMessage(
                `File extended until ${dateFormat.format(new Date(expiresAt))}.`,
            );
        } catch {
            setMessage("Couldn’t extend this file. Please try again.");
        } finally {
            setExtending(null);
        }
    }

    if (failure === "signed-out") {
        return (
            <p>
                Your session has ended.{" "}
                <InlineLink href="/sign-in?next=/media">Sign in</InlineLink> to
                view your media.
            </p>
        );
    }

    const nextCursor = page?.nextCursor;
    return (
        <>
            {failure === "load" ? (
                <LoadError
                    paths={mediaPaths}
                    onRetry={() => setAttempt((n) => n + 1)}
                >
                    Couldn’t load your media.
                </LoadError>
            ) : !page ? (
                <CardLoading />
            ) : page.items.length === 0 ? (
                <p>
                    {cursor || page.hasMore
                        ? "No available files on this page."
                        : "No media yet."}
                </p>
            ) : (
                <Surface className="max-w-full overflow-x-auto">
                    <Table aria-label="Your media">
                        <TableHead>
                            <TableRow>
                                {[
                                    "Date added",
                                    "File type",
                                    "Source",
                                    "Expires in",
                                    "Actions",
                                ].map((heading) => (
                                    <TableHeaderCell key={heading} scope="col">
                                        {heading}
                                    </TableHeaderCell>
                                ))}
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {page.items.map((item) => (
                                <MediaRow
                                    key={item.id}
                                    item={item}
                                    extending={extending}
                                    extend={extend}
                                />
                            ))}
                        </TableBody>
                    </Table>
                </Surface>
            )}
            {message && <output aria-live="polite">{message}</output>}
            {(cursor || nextCursor) && (
                <nav aria-label="Media pages" className="flex gap-2">
                    {cursor && (
                        <Button size="sm" intent="neutral" onClick={previous}>
                            Previous
                        </Button>
                    )}
                    {nextCursor && (
                        <Button
                            size="sm"
                            intent="neutral"
                            onClick={() => next(nextCursor)}
                        >
                            Next
                        </Button>
                    )}
                </nav>
            )}
        </>
    );
}

function MediaRow({
    item,
    extending,
    extend,
}: {
    item: MediaLibraryItem;
    extending: string | null;
    extend: (item: MediaLibraryItem) => void;
}) {
    const remaining = Date.parse(item.expiresAt) - Date.now();
    const days = Math.ceil(remaining / DAY_MS);
    const canExtend =
        remaining > 0 &&
        remaining <= R2_LIFECYCLE_TTL_MS - DEFAULT_R2_TTL_REFRESH_AGE_MS;
    return (
        <TableRow>
            <TableCell>
                <time dateTime={item.createdAt}>
                    {dateFormat.format(new Date(item.createdAt))}
                </time>
            </TableCell>
            <TableCell>{item.contentType}</TableCell>
            <TableCell>
                {item.source === "uploaded" ? "Uploaded" : "Generated"}
            </TableCell>
            <TableCell>
                <time
                    dateTime={item.expiresAt}
                    title={dateFormat.format(new Date(item.expiresAt))}
                >
                    {days <= 0
                        ? "Expired"
                        : days === 1
                          ? "1 day"
                          : `${days} days`}
                </time>
            </TableCell>
            <TableCell>
                <div className="flex items-center gap-3">
                    <ExternalLinkButton
                        href={item.url}
                        size="sm"
                        intent="neutral"
                        external
                    >
                        Open
                    </ExternalLinkButton>
                    {canExtend && (
                        <Button
                            size="sm"
                            intent="neutral"
                            disabled={extending !== null}
                            onClick={() => extend(item)}
                        >
                            {extending === item.id ? "Extending…" : "Extend"}
                        </Button>
                    )}
                </div>
            </TableCell>
        </TableRow>
    );
}
