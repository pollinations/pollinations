import {
    AudioIcon,
    Button,
    CheckIcon,
    Chip,
    ClockIcon,
    ConfirmationDialog,
    CopyButton,
    CopyStateIcon,
    DownloadIcon,
    Dropdown,
    DropdownItem,
    EditableCombobox,
    EditableComboboxToken,
    ExternalLinkIcon,
    EyeIcon,
    EyeOffIcon,
    FileIcon,
    IconButton,
    ImageIcon,
    InlineLink,
    LinkIcon,
    NoMatches,
    SearchIcon,
    Section,
    Surface,
    TabButton,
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
                        Files are kept for 30 days. A file that matches an
                        earlier identical request keeps that request’s date, so
                        it can have less time left. When 15 days or less remain,
                        Extend gives it 30 more days from the moment you click.
                    </span>
                </p>
                <p className="flex items-start gap-1.5">
                    <TrashIcon
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                        Delete removes your upload everywhere. Remove takes a
                        generated file off your list only: others who made the
                        same request keep it, and it expires on its own.
                    </span>
                </p>
                <p className="flex items-start gap-1.5">
                    <EyeIcon
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                        Only you can see this list. Anyone with a file’s link
                        can open that file. Adding tags to an upload shows it in
                        public galleries.
                    </span>
                </p>
            </Footnotes>
        </Section>
    );
}

// The list is always newest first: other orders would need every page.
// Only generated files have a model.
const columnsFor = (source: Source) =>
    source === "generated"
        ? ["Date", "File", "Model", "Size", "Actions", "Expires"]
        : ["Date", "File", "Tags", "Size", "Actions", "Expires"];
// Uploads and generated files follow different rules (Delete vs. expiry,
// searchable names vs. none), so the page never mixes them.
type Source = "generated" | "uploaded";
const sources = [
    { value: "generated", label: "Generated" },
    { value: "uploaded", label: "Uploaded" },
] as const;
// Automatic requests per "Show more"; each reads up to one page of files.
const autoPages = 4;
const typeFilters = [
    { value: "", label: "All" },
    { value: "image", label: "Image" },
    { value: "video", label: "Video" },
    { value: "audio", label: "Audio" },
    // Generated files are always image, video or audio.
    { value: "other", label: "Other" },
] as const;
type TypeFilter = (typeof typeFilters)[number]["value"];
const typeIcons = { image: ImageIcon, audio: AudioIcon, video: VideoIcon };
const formatNames: Record<string, string> = {
    "audio/mpeg": "MP3",
    "audio/x-wav": "WAV",
    "image/svg+xml": "SVG",
    "image/webp": "WebP",
    "video/quicktime": "QuickTime",
    "video/webm": "WebM",
    "audio/webm": "WebM",
    "application/octet-stream": "File",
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
    return {
        item,
        icon:
            type === "image" || type === "video" || type === "audio"
                ? typeIcons[type]
                : FileIcon,
        format: formatNames[mime] ?? (subtype ?? mime).toUpperCase(),
        tags: item.tags.join(", "),
    };
}

export function MediaResults() {
    const [source, setSource] = useState<Source>("generated");
    const [type, setType] = useState<TypeFilter>("");
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState("");
    const searchLabel =
        source === "generated" ? "Search by model" : "Search by name or tag";
    const typeLabel =
        typeFilters.find(({ value }) => value === type)?.label ?? "All";
    useEffect(() => {
        const timer = setTimeout(() => setQuery(search.trim()), 300);
        return () => clearTimeout(timer);
    }, [search]);
    return (
        <>
            {/* Same tab buttons and search placement as Models. */}
            <div className="flex flex-col items-start gap-3">
                <div className="flex flex-wrap gap-1.5">
                    {sources.map(({ value, label }) => (
                        <TabButton
                            key={value}
                            active={source === value}
                            onClick={() => {
                                if (value === source) return;
                                setSource(value);
                                setSearch("");
                                setQuery("");
                                if (type === "other") setType("");
                            }}
                            ariaLabel={label}
                        >
                            {label}
                        </TabButton>
                    ))}
                </div>
                {/* Type sits in the search box, like Status on Models. */}
                <div className="w-full">
                    <EditableCombobox
                        search
                        value={search}
                        options={[]}
                        onChange={setSearch}
                        onBlur={() => setSearch(search.trim())}
                        placeholder={`${searchLabel}…`}
                        maxLength={100}
                        aria-label={searchLabel}
                        autoComplete="off"
                        startContent={
                            <>
                                <SearchIcon
                                    aria-hidden="true"
                                    className="pointer-events-none ml-1 mr-0.5 h-4 w-4 shrink-0 text-theme-text-muted"
                                />
                                <Dropdown
                                    className="catalog-filter-menu min-w-32 p-1"
                                    trigger={() => (
                                        <EditableComboboxToken
                                            label="Type"
                                            value={typeLabel}
                                            className="catalog-filter-trigger"
                                            aria-label={`Change Type filter: ${typeLabel}`}
                                        />
                                    )}
                                >
                                    {(close) =>
                                        typeFilters
                                            .filter(
                                                ({ value }) =>
                                                    source === "uploaded" ||
                                                    value !== "other",
                                            )
                                            .map(({ value, label }) => (
                                                <DropdownItem
                                                    key={value || "all"}
                                                    type="button"
                                                    aria-pressed={
                                                        type === value
                                                    }
                                                    onClick={() => {
                                                        setType(value);
                                                        close();
                                                    }}
                                                    className="catalog-filter-option"
                                                >
                                                    {label}
                                                    <CheckIcon
                                                        aria-hidden="true"
                                                        className={`ml-auto h-3.5 w-3.5 shrink-0 ${type === value ? "" : "invisible"}`}
                                                    />
                                                </DropdownItem>
                                            ))
                                    }
                                </Dropdown>
                            </>
                        }
                    />
                </div>
            </div>
            {/* A new filter starts again from the first page. */}
            <MediaList
                key={`${source}/${type}/${query}`}
                source={source}
                type={type}
                query={query}
                onClear={() => {
                    setSearch("");
                    setQuery("");
                    setType("");
                }}
            />
        </>
    );
}

function MediaList({
    source,
    type,
    query,
    onClear,
}: {
    source: Source;
    type: TypeFilter;
    query: string;
    onClear: () => void;
}) {
    const columns = columnsFor(source);
    const [catalog, setCatalog] = useState<MediaLibraryPage | null>(null);
    const [visibleCount, setVisibleCount] = useState(pageSize);
    const rows = useMemo(
        () => (catalog?.items ?? []).map(describeFile),
        [catalog],
    );
    const cursor = catalog?.nextCursor ?? undefined;
    // Filters can leave pages short, so automatic loading stops after a few
    // requests and the person chooses to search further.
    const [fetched, setFetched] = useState(0);
    const wantMore = !!catalog && catalog.hasMore && rows.length < visibleCount;
    const needPage = !catalog || (wantMore && fetched < autoPages);
    const paused = wantMore && !needPage;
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
                {
                    query: {
                        cursor,
                        limit: String(pageSize),
                        source,
                        ...(type && { type }),
                        ...(query && { q: query }),
                    },
                },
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
            setFetched((n) => n + 1);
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
    }, [cursor, needPage, attempt, query, source, type]);

    const [deleteTarget, setDeleteTarget] = useState<MediaLibraryItem | null>(
        null,
    );
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState("");

    // Uploads are deleted; generated files are shared, so they are only
    // removed from this list.
    const removing = deleteTarget?.source === "generated";
    async function confirmDelete() {
        if (!deleteTarget || deleting) return;
        setDeleting(true);
        setDeleteError("");
        try {
            const param = { id: deleteTarget.id };
            const response = removing
                ? await apiClient.account.media[":id"].remove.$post({ param })
                : await apiClient.account.media[":id"].$delete({
                      param,
                      json: { storedAt: deleteTarget.storedAt },
                  });
            if (response.status === 401) {
                setFailure("signed-out");
                return;
            }
            if (response.status === 429) {
                setDeleteError(MEDIA_LIBRARY_RATE_LIMIT_MESSAGE);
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
                !response.ok
                    ? "This file is no longer available."
                    : removing
                      ? "Removed from your library."
                      : "Upload deleted.",
            );
        } catch {
            setDeleteError(
                removing
                    ? "Couldn’t remove this file. Please try again."
                    : "Couldn’t delete this upload. Please try again.",
            );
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
    return (
        <>
            <Surface className="max-w-full overflow-x-auto">
                <Table aria-label="Your media">
                    <TableHead>
                        <TableRow className="hover:bg-transparent">
                            {columns.map((label) => (
                                <TableHeaderCell
                                    key={label}
                                    className="whitespace-nowrap"
                                    scope="col"
                                >
                                    {label}
                                </TableHeaderCell>
                            ))}
                        </TableRow>
                    </TableHead>
                    <TableBody>
                        {!rows.length ? (
                            <TableRow className="hover:bg-transparent">
                                <TableCell colSpan={columns.length}>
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
                                    ) : paused ? (
                                        "No matches in the files searched so far."
                                    ) : query || type ? (
                                        <NoMatches
                                            things="files"
                                            query={query}
                                            clearLabel="Clear search and filters"
                                            onClear={onClear}
                                        />
                                    ) : source === "uploaded" ? (
                                        "No uploads yet."
                                    ) : (
                                        "No generated files yet."
                                    )}
                                </TableCell>
                            </TableRow>
                        ) : (
                            rows.slice(0, visibleCount).map((file) => (
                                <MediaRow
                                    key={file.item.id}
                                    file={file}
                                    source={source}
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
                    {...(removing
                        ? {
                              title: "Remove this file from your library?",
                              description:
                                  "Its link keeps working until the file expires.",
                              confirmLabel: deleting ? "Removing…" : "Remove",
                          }
                        : {
                              title: "Delete upload?",
                              description:
                                  "Its link will stop working and it will be removed from all public galleries. Copies already downloaded by browsers or saved by other apps can't be removed.",
                              confirmLabel: deleting
                                  ? "Deleting…"
                                  : "Delete upload",
                          })}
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
            {(rows.length > 0 || paused) && showMore && !failure && (
                <div data-theme="neutral" className="flex justify-center">
                    <Button
                        disabled={needPage}
                        loading={needPage}
                        onClick={() => {
                            setFetched(0);
                            if (!paused)
                                setVisibleCount((count) => count + pageSize);
                        }}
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
    source,
    extending,
    extend,
    onDelete,
}: {
    file: ReturnType<typeof describeFile>;
    source: Source;
    extending: string | null;
    onDelete: (item: MediaLibraryItem) => void;
    extend: (item: MediaLibraryItem) => void;
}) {
    const { item, icon: TypeIcon } = file;
    const addedDate = new Date(item.createdAt);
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
    // Row actions repeat on every row, so name the file in each label.
    const fileLabel = item.name ?? `${file.format} file`;
    const downloadUrl = new URL(item.url);
    downloadUrl.searchParams.set("download", "1");
    return (
        <TableRow className="hover:bg-transparent">
            <TableCell>
                <Tooltip
                    content={dateFormat.format(addedDate)}
                    ariaLabel={formatAddedDate(addedDate)}
                    tapEnabled
                    className="whitespace-nowrap"
                >
                    <time
                        dateTime={item.createdAt}
                        className="whitespace-nowrap"
                    >
                        {formatAddedDate(addedDate)}
                    </time>
                </Tooltip>
            </TableCell>
            <TableCell>
                <div className="flex max-w-40">
                    <span className="flex min-w-0 max-w-full items-center gap-1.5">
                        <TypeIcon
                            aria-hidden="true"
                            className="h-4 w-4 shrink-0"
                        />
                        {/* Generated files and unnamed uploads show their format;
                            a cut-off name shows in full on hover. */}
                        {item.name ? (
                            <Tooltip
                                content={item.name}
                                tapEnabled
                                displayContents
                                className="min-w-0 max-w-full"
                            >
                                <span className="min-w-0 truncate">
                                    {item.name}
                                </span>
                            </Tooltip>
                        ) : (
                            <span className="text-theme-text-muted">
                                {file.format}
                            </span>
                        )}
                    </span>
                </div>
            </TableCell>
            {source === "uploaded" && (
                <TableCell>
                    {item.tags.length ? (
                        // A long tag is cut off; the tooltip lists every tag.
                        <Tooltip
                            content={file.tags}
                            tapEnabled
                            ariaLabel={file.tags}
                        >
                            <Chip
                                size="sm"
                                intent="neutral"
                                className="max-w-32 whitespace-nowrap"
                            >
                                <span className="min-w-0 truncate">
                                    {item.tags[0]}
                                </span>
                                {item.tags.length > 1 &&
                                    `+${item.tags.length - 1}`}
                            </Chip>
                        </Tooltip>
                    ) : (
                        <span className="text-theme-text-muted">—</span>
                    )}
                </TableCell>
            )}
            {source === "generated" && (
                <TableCell>
                    {item.model ? (
                        // Drop the publisher prefix; the tooltip keeps the full id.
                        <Tooltip content={item.model} tapEnabled>
                            <span className="block max-w-40 truncate">
                                {item.model.split("/").at(-1)}
                            </span>
                        </Tooltip>
                    ) : (
                        <span className="text-theme-text-muted">—</span>
                    )}
                </TableCell>
            )}
            <TableCell className="whitespace-nowrap tabular-nums">
                {formatSize(item.size)}
            </TableCell>
            <TableCell>
                <div className="flex items-center gap-3">
                    <span className="inline-flex shrink-0">
                        <CopyButton
                            value={item.id}
                            aria-label={`Copy ID for ${fileLabel}`}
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
                            aria-label={`Copy link for ${fileLabel}`}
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
                                aria-label={`Download ${fileLabel}`}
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
                                aria-label={`Open ${fileLabel} in new tab`}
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
                    {item.canDelete ? (
                        <IconButton
                            title="Delete upload"
                            aria-label={`Delete upload ${fileLabel}`}
                            variant="ghost"
                            onClick={() => onDelete(item)}
                        >
                            <TrashIcon aria-hidden="true" className="h-4 w-4" />
                        </IconButton>
                    ) : (
                        item.source === "generated" && (
                            <IconButton
                                title="Remove from library"
                                aria-label={`Remove ${fileLabel} from library`}
                                variant="ghost"
                                onClick={() => onDelete(item)}
                            >
                                <EyeOffIcon
                                    aria-hidden="true"
                                    className="h-4 w-4"
                                />
                            </IconButton>
                        )
                    )}
                </div>
            </TableCell>
            <TableCell className="whitespace-nowrap">
                <div className="flex items-center gap-3">
                    <Tooltip
                        tapEnabled
                        content={`Expires ${dateFormat.format(new Date(item.expiresAt))}. ${eligibility}`}
                    >
                        <time
                            dateTime={item.expiresAt}
                            className="inline-block w-14 tabular-nums"
                        >
                            {days <= 0
                                ? "Expired"
                                : days === 1
                                  ? "1 day"
                                  : `${days} days`}
                        </time>
                    </Tooltip>
                    {canExtend && (
                        <Button
                            size="sm"
                            intent="commit"
                            icon={<ClockIcon />}
                            loading={extending === item.id}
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
