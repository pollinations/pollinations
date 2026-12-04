import {
    AudioIcon,
    Button,
    ClockIcon,
    CloudUploadIcon,
    CopyButton,
    CopyStateIcon,
    ExternalLinkButton,
    EyeIcon,
    ImageIcon,
    InlineLink,
    LinkIcon,
    Section,
    SparklesIcon,
    Surface,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeaderCell,
    TableRow,
    Tooltip,
    VideoIcon,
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
import { useEffect, useMemo, useState } from "react";
import { apiClient } from "../api.ts";
import { CatalogSearchInput } from "../components/catalog-search-input.tsx";
import { CopyDocs } from "../components/copy-docs.tsx";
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
const shortDateFormat = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
});

function formatAddedDate(date: Date) {
    return date.getFullYear() === new Date().getFullYear()
        ? shortDateFormat.format(date)
        : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

const mediaPaths = ["/api/account/media"];

function MediaPage() {
    const { user } = Route.useRouteContext();
    return user ? <MediaLibrary key={user.id} /> : null;
}

function MediaLibrary() {
    return (
        <Section title="Media" action={<CopyDocs section="media-storage" />}>
            <MediaResults />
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

const columns = {
    source: "Source",
    type: "File type",
    format: "Format",
    size: "Size",
    createdAt: "Date added",
    expiresAt: "Expires in",
} as const;
type SortKey = keyof typeof columns;
const pageSize = 25;
const mediaTypes = {
    image: { label: "Image", icon: ImageIcon },
    audio: { label: "Audio", icon: AudioIcon },
    video: { label: "Video", icon: VideoIcon },
};
const formatNames: Record<string, string> = {
    "audio/mpeg": "MP3",
    "audio/x-wav": "WAV",
    "image/svg+xml": "SVG",
    "image/webp": "WebP",
    "video/quicktime": "QuickTime",
    "video/webm": "WebM",
    "audio/webm": "WebM",
};

const kilobyte = 1_000;
const megabyte = 1_000_000;
const sizeFormat = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 1,
});

function formatSize(bytes: number | null) {
    if (bytes === null) return "—";
    if (bytes > 0 && bytes < kilobyte) return "<1 KB";
    return bytes < megabyte
        ? `${sizeFormat.format(bytes / kilobyte)} KB`
        : `${sizeFormat.format(bytes / megabyte)} MB`;
}

function describeFile(item: MediaLibraryItem) {
    const mime = item.contentType.split(";")[0].trim().toLowerCase();
    const [type, subtype] = mime.split("/");
    const mediaType =
        type === "image" || type === "video" || type === "audio"
            ? mediaTypes[type]
            : undefined;
    const source = item.source === "uploaded" ? "Uploaded" : "Generated";
    const remaining = Date.parse(item.expiresAt) - Date.now();
    const canExtend =
        remaining > 0 &&
        remaining <= R2_LIFECYCLE_TTL_MS - DEFAULT_R2_TTL_REFRESH_AGE_MS;
    return {
        item,
        source,
        type: mediaType?.label ?? "File",
        icon: mediaType?.icon,
        format: formatNames[mime] ?? (subtype ?? mime).toUpperCase(),
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        canExtend,
    };
}

function MediaResults() {
    const [catalog, setCatalog] = useState<MediaLibraryPage | null>(null);
    const [search, setSearch] = useState("");
    const [sort, setSort] = useState<{
        key: SortKey;
        direction: "asc" | "desc";
    }>({ key: "createdAt", direction: "desc" });
    const [pageIndex, setPageIndex] = useState(0);
    const naturalOrder = sort.key === "createdAt" && sort.direction === "desc";
    const terms = search.trim().toLowerCase();
    const rows = useMemo(() => {
        // A partially loaded library cannot give a reliable first page in a new order.
        if (!naturalOrder && catalog?.hasMore) return [];
        let files = (catalog?.items ?? []).map(describeFile);
        if (terms) {
            const words = terms.split(/\s+/);
            files = files.filter(
                ({ item, source, type, format, createdAt, expiresAt }) => {
                    const text = [
                        source,
                        type,
                        format,
                        item.contentType,
                        item.id,
                        ...item.tags,
                        formatAddedDate(new Date(createdAt)),
                        dateFormat.format(new Date(createdAt)),
                        dateFormat.format(new Date(expiresAt)),
                    ]
                        .join(" ")
                        .toLowerCase();
                    return words.every((word) => text.includes(word));
                },
            );
        }
        // The API already delivers newest first. Other orders need every page.
        if (!naturalOrder) {
            const { key, direction } = sort;
            const order = direction === "asc" ? 1 : -1;
            files.sort((a, b) => {
                if (key !== "size") return a[key].localeCompare(b[key]) * order;
                const left = a.item.size;
                const right = b.item.size;
                if (left === null) return right === null ? 0 : 1;
                if (right === null) return -1;
                return (left - right) * order;
            });
        }
        return files;
    }, [catalog, terms, naturalOrder, sort]);
    const cursor = catalog?.nextCursor ?? undefined;
    const needPage =
        !catalog ||
        (catalog.hasMore &&
            (!naturalOrder || rows.length < (pageIndex + 1) * pageSize));
    const limit = terms || !naturalOrder ? "100" : String(pageSize);
    const [failure, setFailure] = useState<"signed-out" | "load" | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [extending, setExtending] = useState<string | null>(null);
    const [message, setMessage] = useState("");
    useEffect(() => {
        setFailure(null);
        if (!needPage) return;
        const controller = new AbortController();
        async function load() {
            const response = await apiClient.account.media.$get(
                { query: { cursor, limit } },
                { init: { signal: controller.signal } },
            );
            if (controller.signal.aborted) return;
            if (response.status === 401) {
                setFailure("signed-out");
                return;
            }
            if (!response.ok) throw new Error();
            const data = await response.json();
            if (controller.signal.aborted) return;
            setCatalog((previous) => {
                const items = new Map(
                    previous?.items.map((item) => [item.id, item]),
                );
                for (const item of data.items)
                    if (!items.has(item.id)) items.set(item.id, item);
                return { ...data, items: [...items.values()] };
            });
        }
        void load().catch(() => {
            if (!controller.signal.aborted) setFailure("load");
        });
        return () => controller.abort();
    }, [cursor, needPage, limit, attempt]);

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
                setCatalog(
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
            setCatalog(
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

    const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
    const currentPage = catalog?.hasMore
        ? pageIndex
        : Math.min(pageIndex, lastPage);
    const start = currentPage * pageSize;
    const loading =
        !catalog ||
        (!naturalOrder && catalog.hasMore) ||
        (needPage && rows.length <= start);
    function changeSort(key: SortKey) {
        setSort({
            key,
            direction:
                sort.key === key && sort.direction === "asc" ? "desc" : "asc",
        });
        setPageIndex(0);
    }
    return (
        <>
            <CatalogSearchInput
                label="Search media"
                value={search}
                onChange={(value) => {
                    setSearch(value);
                    setPageIndex(0);
                }}
            />
            <Surface className="max-w-full overflow-x-auto">
                <Table aria-label="Your media">
                    <TableHead>
                        <TableRow className="hover:bg-transparent">
                            {(Object.keys(columns) as SortKey[]).map((key) => (
                                <TableHeaderCell
                                    key={key}
                                    scope="col"
                                    active={sort.key === key}
                                    sortDirection={sort.direction}
                                    onSort={() => changeSort(key)}
                                >
                                    {columns[key]}
                                </TableHeaderCell>
                            ))}
                            <TableHeaderCell scope="col">
                                Actions
                            </TableHeaderCell>
                        </TableRow>
                    </TableHead>
                    <TableBody>
                        {failure === "load" || loading || !rows.length ? (
                            <TableRow className="hover:bg-transparent">
                                <TableCell
                                    colSpan={Object.keys(columns).length + 1}
                                >
                                    {failure === "load" ? (
                                        <LoadError
                                            paths={mediaPaths}
                                            onRetry={() =>
                                                setAttempt((n) => n + 1)
                                            }
                                        >
                                            Couldn’t load your media.
                                        </LoadError>
                                    ) : loading ? (
                                        <CardLoading />
                                    ) : terms ? (
                                        "No matching files."
                                    ) : (
                                        "No media yet."
                                    )}
                                </TableCell>
                            </TableRow>
                        ) : (
                            rows
                                .slice(start, start + pageSize)
                                .map((file) => (
                                    <MediaRow
                                        key={file.item.id}
                                        file={file}
                                        extending={extending}
                                        extend={extend}
                                    />
                                ))
                        )}
                    </TableBody>
                </Table>
            </Surface>
            {message && <output aria-live="polite">{message}</output>}
            {!loading &&
                !failure &&
                (currentPage > 0 ||
                    currentPage < lastPage ||
                    catalog?.hasMore) && (
                    <nav aria-label="Media pages" className="flex gap-2">
                        {currentPage > 0 && (
                            <Button
                                size="sm"
                                intent="neutral"
                                onClick={() => setPageIndex(currentPage - 1)}
                            >
                                Previous
                            </Button>
                        )}
                        {(currentPage < lastPage || catalog?.hasMore) && (
                            <Button
                                size="sm"
                                intent="neutral"
                                onClick={() => setPageIndex(currentPage + 1)}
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
    file,
    extending,
    extend,
}: {
    file: ReturnType<typeof describeFile>;
    extending: string | null;
    extend: (item: MediaLibraryItem) => void;
}) {
    const { item, icon: TypeIcon } = file;
    const addedDate = new Date(item.createdAt);
    const SourceIcon =
        item.source === "uploaded" ? CloudUploadIcon : SparklesIcon;
    const remaining = Date.parse(item.expiresAt) - Date.now();
    const days = Math.ceil(remaining / DAY_MS);
    return (
        <TableRow className="hover:bg-transparent">
            <TableCell>
                <Tooltip
                    content={file.source}
                    ariaLabel={file.source}
                    tapEnabled
                >
                    <SourceIcon aria-hidden="true" className="h-4 w-4" />
                </Tooltip>
            </TableCell>
            <TableCell>
                <span className="inline-flex items-center gap-1.5">
                    {TypeIcon && (
                        <TypeIcon aria-hidden="true" className="h-4 w-4" />
                    )}
                    {file.type}
                </span>
            </TableCell>
            <TableCell>{file.format}</TableCell>
            <TableCell className="whitespace-nowrap tabular-nums">
                {formatSize(item.size)}
            </TableCell>
            <TableCell>
                <Tooltip
                    content={dateFormat.format(addedDate)}
                    triggerAs="span"
                    tapEnabled
                    className="whitespace-nowrap"
                >
                    <time dateTime={item.createdAt}>
                        {formatAddedDate(addedDate)}
                    </time>
                </Tooltip>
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
                    <span className="inline-flex shrink-0">
                        <ExternalLinkButton
                            href={item.url}
                            size="sm"
                            intent="neutral"
                            external
                            className="h-7 rounded-r-none py-0"
                        >
                            Open
                        </ExternalLinkButton>
                        <CopyButton
                            value={item.url}
                            aria-label="Copy link"
                            tooltip="Copy link"
                            variant="button"
                            intent="neutral"
                            className="h-7 min-h-7 rounded-l-none border-l-theme-text-muted/25 px-2 py-0"
                        >
                            {(copied) =>
                                copied ? (
                                    <CopyStateIcon
                                        copied
                                        className="h-3.5 w-3.5"
                                    />
                                ) : (
                                    <LinkIcon className="h-3.5 w-3.5" />
                                )
                            }
                        </CopyButton>
                    </span>
                    {file.canExtend && (
                        <Button
                            size="sm"
                            intent="commit"
                            icon={<ClockIcon />}
                            aria-busy={extending === item.id}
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
