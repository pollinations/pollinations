import {
    AudioIcon,
    Button,
    Chip,
    ClockIcon,
    CloudUploadIcon,
    ConfirmationDialog,
    CopyButton,
    CopyStateIcon,
    DownloadIcon,
    ExternalLinkIcon,
    EyeIcon,
    IconButton,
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
    TrashIcon,
    VideoIcon,
} from "@pollinations/ui";
import {
    MEDIA_LIBRARY_RATE_LIMIT_MESSAGE,
    type MediaLibraryItem,
    type MediaLibraryPage,
    MEDIA_LIBRARY_PAGE_SIZE as pageSize,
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
                        Files are stored for 30 days. Cached files may have less
                        time left. Extend appears when 15 days or less remain
                        and resets expiry to 30 days from then.
                    </span>
                </p>
                <p className="flex items-start gap-1.5">
                    <EyeIcon
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                        Your list is private. Anyone with a file’s link can view
                        it. Tags publish uploads to public galleries.
                    </span>
                </p>
            </Footnotes>
        </Section>
    );
}

const columns = {
    createdAt: "Date",
    format: "Format",
    tags: "Tags",
    size: "Size",
    expiresAt: "Expires",
} as const;
type SortKey = keyof typeof columns;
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
    return {
        item,
        source,
        type: mediaType?.label ?? "File",
        icon: mediaType?.icon,
        format: formatNames[mime] ?? (subtype ?? mime).toUpperCase(),
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        tags: item.tags.join(", "),
    };
}

function MediaResults() {
    const [catalog, setCatalog] = useState<MediaLibraryPage | null>(null);
    const [search, setSearch] = useState("");
    const [sort, setSort] = useState<{
        key: SortKey;
        direction: "asc" | "desc";
    }>({ key: "createdAt", direction: "desc" });
    const [visibleCount, setVisibleCount] = useState(pageSize);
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
        (catalog.hasMore && (!naturalOrder || rows.length < visibleCount));
    const [failure, setFailure] = useState<
        "signed-out" | "load" | "limited" | null
    >(null);
    const [attempt, setAttempt] = useState(0);
    const [extending, setExtending] = useState<string | null>(null);
    const [message, setMessage] = useState("");
    useEffect(() => {
        setFailure(null);
        if (!needPage) return;
        const controller = new AbortController();
        async function load() {
            const response = await apiClient.account.media.$get(
                { query: { cursor, limit: String(pageSize) } },
                { init: { signal: controller.signal } },
            );
            if (controller.signal.aborted) return;
            if (response.status === 401) {
                setFailure("signed-out");
                return;
            }
            if (response.status === 429) {
                setFailure("limited");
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
    }, [cursor, needPage, attempt]);

    const [deleteTarget, setDeleteTarget] = useState<MediaLibraryItem | null>(
        null,
    );
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState("");

    async function confirmDelete() {
        if (!deleteTarget || deleting) return;
        setDeleting(true);
        setDeleteError("");
        try {
            const response = await apiClient.account.media[":id"].$delete({
                param: { id: deleteTarget.id },
                json: { storedAt: deleteTarget.storedAt },
            });
            if (response.status === 401) {
                setFailure("signed-out");
                return;
            }
            if (!response.ok && response.status !== 404) throw new Error();
            setCatalog(
                (previous) =>
                    previous && {
                        ...previous,
                        items: previous.items.filter(
                            (row) => row.id !== deleteTarget.id,
                        ),
                    },
            );
            setDeleteTarget(null);
            setMessage(
                response.ok
                    ? "Upload deleted."
                    : "This upload is no longer available.",
            );
        } catch {
            setDeleteError("Couldn’t delete this upload. Please try again.");
        } finally {
            setDeleting(false);
        }
    }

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
            if (response.status === 429) {
                setMessage(MEDIA_LIBRARY_RATE_LIMIT_MESSAGE);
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

    const loadError =
        failure === "limited"
            ? MEDIA_LIBRARY_RATE_LIMIT_MESSAGE
            : failure === "load"
              ? rows.length
                  ? "Couldn’t load more files."
                  : "Couldn’t load your media."
              : null;
    const showMore =
        !!catalog && (catalog.hasMore || rows.length > visibleCount);
    function changeSort(key: SortKey) {
        setSort({
            key,
            direction:
                sort.key === key && sort.direction === "asc" ? "desc" : "asc",
        });
        setVisibleCount(pageSize);
    }
    return (
        <>
            <CatalogSearchInput
                label="Search media"
                value={search}
                onChange={(value) => {
                    setSearch(value);
                    setVisibleCount(pageSize);
                }}
            />
            <Surface className="max-w-full overflow-x-auto">
                <Table aria-label="Your media">
                    <TableHead>
                        <TableRow className="hover:bg-transparent">
                            {(Object.keys(columns) as SortKey[]).map((key) => (
                                <TableHeaderCell
                                    key={key}
                                    className="whitespace-nowrap"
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
                        {!rows.length ? (
                            <TableRow className="hover:bg-transparent">
                                <TableCell
                                    colSpan={Object.keys(columns).length + 1}
                                >
                                    {loadError ? (
                                        <LoadError
                                            paths={mediaPaths}
                                            onRetry={() =>
                                                setAttempt((n) => n + 1)
                                            }
                                        >
                                            {loadError}
                                        </LoadError>
                                    ) : needPage ? (
                                        <CardLoading />
                                    ) : terms ? (
                                        "No matching files."
                                    ) : (
                                        "No media yet."
                                    )}
                                </TableCell>
                            </TableRow>
                        ) : (
                            rows.slice(0, visibleCount).map((file) => (
                                <MediaRow
                                    key={file.item.id}
                                    file={file}
                                    extending={extending}
                                    extend={extend}
                                    onDelete={(item) => {
                                        setDeleteError("");
                                        setDeleteTarget(item);
                                    }}
                                />
                            ))
                        )}
                    </TableBody>
                </Table>
            </Surface>
            {deleteTarget && (
                <ConfirmationDialog
                    open
                    title="Delete upload?"
                    description="Its link will stop working and it will be removed from all public galleries."
                    confirmLabel={deleting ? "Deleting…" : "Delete upload"}
                    confirmDisabled={deleting}
                    cancelDisabled={deleting}
                    onCancel={() => setDeleteTarget(null)}
                    onConfirm={confirmDelete}
                >
                    {deleteError && <p role="alert">{deleteError}</p>}
                </ConfirmationDialog>
            )}
            {message && <output aria-live="polite">{message}</output>}
            {rows.length > 0 && loadError && (
                <LoadError
                    paths={mediaPaths}
                    onRetry={() => setAttempt((n) => n + 1)}
                >
                    {loadError}
                </LoadError>
            )}
            {rows.length > 0 && showMore && !failure && (
                <div data-theme="neutral" className="flex justify-center">
                    <Button
                        size="sm"
                        disabled={needPage}
                        aria-busy={needPage}
                        onClick={() =>
                            setVisibleCount((count) => count + pageSize)
                        }
                    >
                        {needPage ? "Loading…" : "Show more"}
                    </Button>
                </div>
            )}
        </>
    );
}

function MediaRow({
    file,
    extending,
    extend,
    onDelete,
}: {
    file: ReturnType<typeof describeFile>;
    extending: string | null;
    onDelete: (item: MediaLibraryItem) => void;
    extend: (item: MediaLibraryItem) => void;
}) {
    const { item, icon: TypeIcon } = file;
    const addedDate = new Date(item.createdAt);
    const SourceIcon =
        item.source === "uploaded" ? CloudUploadIcon : SparklesIcon;
    const remaining = Date.parse(item.expiresAt) - Date.now();
    const days = Math.ceil(remaining / DAY_MS);
    const wait = Math.ceil(
        (remaining - (R2_LIFECYCLE_TTL_MS - DEFAULT_R2_TTL_REFRESH_AGE_MS)) /
            DAY_MS,
    );
    const canExtend = remaining > 0 && wait <= 0;
    const eligibility =
        remaining <= 0
            ? "Expired."
            : canExtend
              ? "Extend available now."
              : `Extend available in ${wait} ${wait === 1 ? "day" : "days"}.`;
    const downloadUrl = new URL(item.url);
    downloadUrl.searchParams.set("download", "1");
    return (
        <TableRow className="hover:bg-transparent">
            <TableCell>
                <Tooltip
                    content={`${file.source} · ${dateFormat.format(addedDate)}`}
                    ariaLabel={`${file.source} ${formatAddedDate(addedDate)}`}
                    tapEnabled
                    className="whitespace-nowrap"
                >
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                        <SourceIcon
                            aria-hidden="true"
                            className={
                                item.source === "uploaded"
                                    ? "h-4 w-4 shrink-0 text-intent-info-text"
                                    : "h-4 w-4 shrink-0 text-intent-warning-text"
                            }
                        />
                        <time dateTime={item.createdAt}>
                            {formatAddedDate(addedDate)}
                        </time>
                    </span>
                </Tooltip>
            </TableCell>
            <TableCell>
                <Tooltip
                    content={file.type}
                    ariaLabel={`${file.type}, ${file.format}`}
                    tapEnabled
                >
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                        {TypeIcon && (
                            <TypeIcon
                                aria-hidden="true"
                                className="h-4 w-4 shrink-0"
                            />
                        )}
                        {file.format}
                    </span>
                </Tooltip>
            </TableCell>
            <TableCell>
                {item.tags.length > 1 ? (
                    <Tooltip
                        content={file.tags}
                        tapEnabled
                        ariaLabel={file.tags}
                    >
                        <Chip
                            size="sm"
                            intent="neutral"
                            className="whitespace-nowrap"
                        >
                            {item.tags[0]} +{item.tags.length - 1}
                        </Chip>
                    </Tooltip>
                ) : item.tags.length ? (
                    <Chip
                        size="sm"
                        intent="neutral"
                        className="whitespace-nowrap"
                    >
                        {item.tags[0]}
                    </Chip>
                ) : (
                    "—"
                )}
            </TableCell>
            <TableCell className="whitespace-nowrap tabular-nums">
                {formatSize(item.size)}
            </TableCell>
            <TableCell>
                <Tooltip
                    tapEnabled
                    content={`Expires ${dateFormat.format(new Date(item.expiresAt))}. ${eligibility}`}
                >
                    <time dateTime={item.expiresAt}>
                        {days <= 0
                            ? "Expired"
                            : days === 1
                              ? "1 day"
                              : `${days} days`}
                    </time>
                </Tooltip>
            </TableCell>
            <TableCell>
                <div className="flex items-center gap-3">
                    <span className="inline-flex shrink-0">
                        <CopyButton
                            value={item.id}
                            aria-label="Copy ID"
                            tooltip="Copy ID"
                            variant="button"
                            intent="neutral"
                            className="h-7 min-h-7 w-8 rounded-r-none p-0"
                        >
                            {(copied) =>
                                copied ? (
                                    <CopyStateIcon
                                        copied
                                        className="h-3.5 w-3.5"
                                    />
                                ) : (
                                    "ID"
                                )
                            }
                        </CopyButton>
                        <CopyButton
                            value={item.url}
                            aria-label="Copy link"
                            tooltip="Copy link"
                            variant="button"
                            intent="neutral"
                            className="h-7 min-h-7 w-8 rounded-none border-l-theme-text-muted/25 p-0"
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
                        <Tooltip
                            triggerAs="span"
                            content="Download file"
                            displayContents
                        >
                            <Button
                                as="a"
                                href={downloadUrl.href}
                                aria-label="Download file"
                                intent="neutral"
                                size="sm"
                                className="h-7 w-8 rounded-none border-l-theme-text-muted/25 p-0"
                            >
                                <DownloadIcon
                                    aria-hidden="true"
                                    className="h-4 w-4"
                                />
                            </Button>
                        </Tooltip>
                        <Tooltip
                            triggerAs="span"
                            content="Open in new tab"
                            displayContents
                        >
                            <Button
                                as="a"
                                href={item.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label="Open in new tab"
                                intent="neutral"
                                size="sm"
                                className="h-7 w-8 rounded-l-none border-l-theme-text-muted/25 p-0"
                            >
                                <ExternalLinkIcon
                                    aria-hidden="true"
                                    className="h-4 w-4"
                                />
                            </Button>
                        </Tooltip>
                    </span>
                    {canExtend && (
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
                    {item.source === "uploaded" &&
                        (item.id.startsWith("u_") || item.tags.length > 0) && (
                            <IconButton
                                title="Delete upload"
                                variant="ghost"
                                onClick={() => onDelete(item)}
                            >
                                <TrashIcon
                                    aria-hidden="true"
                                    className="h-4 w-4"
                                />
                            </IconButton>
                        )}
                </div>
            </TableCell>
        </TableRow>
    );
}
