import {
    Alert,
    Button,
    ChatPromptInput,
    ChatPromptInputFooter,
    ChatPromptTextarea,
    ConfirmationDialog,
    CopyButton,
    CopyStateIcon,
    LoadingStatus,
    PlusIcon,
    RefreshIcon,
    Text,
    ToolCallDetails,
    type ToolCallStatus,
    TrashIcon,
} from "@pollinations/ui";
import { useAgentRuns } from "@pollinations/ui/hooks/sdk";
import { Fragment, lazy, type ReactNode, Suspense, useState } from "react";
import {
    type AgentItem,
    type AgentToolCall,
    type AgentTurn,
    finalMedia,
    replyText,
    toolLabel,
    toolMedia,
    withoutMedia,
} from "./agent-turn";

// Loaded with the first reply, so the other tabs do not carry the parser.
const Markdown = lazy(() =>
    import("@pollinations/ui/markdown").then((module) => ({
        default: module.Markdown,
    })),
);

/** Draws one media link with the Playground's own result panel. */
type RenderMedia = (url: string) => ReactNode;

/** The Playground's agent conversations. */
export function useAgentChat(
    agent: string | undefined,
    upload: (file: File) => Promise<string>,
    linkImages = false,
) {
    return useAgentRuns(agent, {
        upload,
        linkImages,
        storageKey: "play-agent",
    });
}

/**
 * Running until a result arrives or the reply ends. Completed is only for a
 * confirmed success: a call that never reports back keeps its name, no status.
 */
function toolStatus(
    call: AgentToolCall,
    turn: AgentTurn["status"],
): ToolCallStatus | null {
    if (call.result) return call.result.isError ? "error" : "complete";
    return turn === "running" ? "running" : null;
}

/** "45s" or "2m 5s". */
function elapsed(turn: AgentTurn) {
    if (!turn.startedAt || !turn.endedAt) return undefined;
    const seconds = Math.max(
        1,
        Math.round((turn.endedAt - turn.startedAt) / 1000),
    );
    return seconds < 60
        ? `${seconds}s`
        : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Where a reply stands, in a few words: the step in hand, or how it ended. */
function TurnStatus({ turn, steps }: { turn: AgentTurn; steps: number }) {
    if (turn.status === "running") {
        const waiting = turn.items.filter(
            (item): item is AgentToolCall =>
                item.type === "tool" && !item.result,
        );
        const current = waiting[waiting.length - 1];
        return (
            <LoadingStatus>
                {current ? `${toolLabel(current.name)}…` : "Working…"}
            </LoadingStatus>
        );
    }
    return (
        <span className="text-sm text-theme-text-muted">
            {[
                turn.status === "done"
                    ? "Done"
                    : turn.status === "stopped"
                      ? "Stopped"
                      : "Interrupted",
                elapsed(turn),
                steps > 0 && `${steps} ${steps === 1 ? "step" : "steps"}`,
            ]
                .filter(Boolean)
                .join(" · ")}
        </span>
    );
}

const TILES =
    "m-0 grid list-none items-start gap-3 p-0 [&>li]:min-w-0 [&>li:has(audio)]:col-span-full";
const SMALL_TILES = `${TILES} [&_a[download]]:origin-bottom-right [&_a[download]]:scale-[0.65]`;

/**
 * One reply: the result, then one line saying where it stands. That line opens
 * the process, in the order it happened: what the agent said, each step, and
 * the files a step made on the way.
 */
export function Reply({
    turn,
    onRetry,
    renderMedia,
}: {
    turn: AgentTurn;
    onRetry?: () => void;
    renderMedia: RenderMedia;
}) {
    const [open, setOpen] = useState(false);
    const running = turn.status === "running";
    const text = replyText(turn);
    const result = running
        ? []
        : finalMedia(turn.items, turn.status === "done");
    const steps = turn.items.filter((item) => item.type === "tool");
    // Keep links in the text unless the result or a tool step displays the file.
    const shownMedia = [...result, ...steps.flatMap(toolMedia)];
    const words = (item: AgentItem & { type: "text" }, key: number) => (
        <Suspense key={key} fallback={item.text}>
            <Markdown media="links">
                {withoutMedia(item.text, shownMedia)}
            </Markdown>
        </Suspense>
    );
    // With no file to show, what the agent said is the result.
    const answer = !running && result.length === 0 && text;
    return (
        <div className="flex min-w-0 flex-col gap-3">
            {running && (
                <div
                    aria-hidden="true"
                    className="h-32 animate-pulse rounded-card bg-theme-bg-subtle motion-reduce:animate-none"
                />
            )}
            {result.length > 0 && (
                <ul
                    aria-label="Result"
                    // One result gets room; several share the row.
                    className={`${TILES} ${result.length === 1 ? "grid-cols-1" : "grid-cols-[repeat(auto-fill,minmax(18rem,1fr))]"}`}
                >
                    {result.map((url) => (
                        <li key={url}>{renderMedia(url)}</li>
                    ))}
                </ul>
            )}
            {answer && (
                <div className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]">
                    {turn.items.map(
                        (item, index) =>
                            item.type === "text" && words(item, index),
                    )}
                    <div className="flex">
                        <CopyButton
                            value={text}
                            variant="button"
                            intent="neutral"
                            aria-label="Copy reply"
                            title="Copy reply"
                            className="polli:h-9 polli:w-9 polli:min-h-0 polli:p-0"
                        >
                            {(copied) => (
                                <CopyStateIcon
                                    copied={copied}
                                    className="size-4"
                                />
                            )}
                        </CopyButton>
                    </div>
                </div>
            )}
            {(turn.status === "interrupted" || turn.status === "stopped") && (
                <Alert
                    intent={turn.status === "interrupted" ? "danger" : "info"}
                >
                    <span className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                            {turn.status === "interrupted"
                                ? (turn.error ?? "The reply was interrupted.")
                                : "Reply stopped."}{" "}
                            Work already completed may still be charged.
                            {onRetry && " Retrying starts a new run."}
                        </span>
                        {onRetry && (
                            <Button
                                size="sm"
                                intent="neutral"
                                icon={<RefreshIcon />}
                                onClick={onRetry}
                            >
                                Retry
                            </Button>
                        )}
                    </span>
                </Alert>
            )}
            <details
                onToggle={(event) => setOpen(event.currentTarget.open)}
                className="min-w-0"
            >
                <summary className="w-fit cursor-pointer marker:text-theme-text-muted">
                    <span className="inline-flex align-middle">
                        <TurnStatus turn={turn} steps={steps.length} />
                    </span>
                </summary>
                {/* Drawn only once opened: the process can hold many files. */}
                {open && (
                    <ol
                        aria-label="Process"
                        className="m-0 mt-3 flex list-none flex-col gap-3 p-0 [overflow-wrap:anywhere]"
                    >
                        {turn.items.map((item, index) =>
                            item.type === "text" ? (
                                // Already shown above when it is the result.
                                !answer && (
                                    <li key={index} className="min-w-0">
                                        {words(item, index)}
                                    </li>
                                )
                            ) : (
                                <li
                                    key={item.callId}
                                    className="flex min-w-0 flex-col gap-2"
                                >
                                    <ToolCallDetails
                                        name={item.name}
                                        label={toolLabel(item.name)}
                                        input={item.arguments}
                                        {...(item.result?.isError
                                            ? { error: item.result.output }
                                            : { output: item.result?.output })}
                                        status={toolStatus(item, turn.status)}
                                    />
                                    {toolMedia(item).length > 0 && (
                                        <ul
                                            aria-label="Made in this step"
                                            className={`${SMALL_TILES} grid-cols-[repeat(auto-fill,minmax(8rem,1fr))]`}
                                        >
                                            {toolMedia(item).map((url) => (
                                                <li key={url}>
                                                    {renderMedia(url)}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </li>
                            ),
                        )}
                    </ol>
                )}
            </details>
        </div>
    );
}

/** Clears the conversation, after asking. It sits beside Send. */
export function NewChatButton({
    agentTitle,
    disabled,
    onClear,
}: {
    agentTitle: string;
    disabled: boolean;
    onClear: () => void;
}) {
    const [confirming, setConfirming] = useState(false);
    return (
        <>
            <Button
                intent="neutral"
                icon={<PlusIcon />}
                disabled={disabled}
                onClick={() => setConfirming(true)}
            >
                New chat
            </Button>
            <ConfirmationDialog
                open={confirming}
                title="Start a new chat?"
                description={`This clears your conversation with ${agentTitle}.`}
                confirmLabel="Clear chat"
                confirmIcon={<TrashIcon />}
                onConfirm={() => {
                    setConfirming(false);
                    onClear();
                }}
                onCancel={() => setConfirming(false)}
            />
        </>
    );
}

/** The Agent tab's inputs: the conversation in its card, then the composer. */
export function AgentChat({
    agentTitle,
    turns,
    draft,
    onDraftChange,
    onSubmit,
    onRetry,
    attachments,
    renderMedia,
}: {
    renderMedia: RenderMedia;
    agentTitle: string;
    turns: AgentTurn[];
    draft: string;
    onDraftChange: (value: string) => void;
    onSubmit: () => void;
    onRetry: () => void;
    /** The upload tiles for the files the agent accepts. */
    attachments?: ReactNode;
}) {
    const last = turns[turns.length - 1];

    return (
        <>
            {turns.length > 0 && (
                <section
                    aria-label={`Conversation with ${agentTitle}`}
                    // The thread is one card. A question is a card inside it;
                    // an answer sits on the thread itself.
                    className="flex min-w-0 flex-col gap-3 rounded-card bg-surface-block p-4"
                >
                    {turns.map((turn) => (
                        // What was asked in a card of its own, then what
                        // came back.
                        <Fragment key={turn.id}>
                            <article
                                aria-label="Request"
                                // Questions sit to the right, answers to the
                                // left: neither takes the full width.
                                className="flex w-fit max-w-[85%] min-w-0 flex-col gap-3 self-end rounded-card bg-theme-bg-subtle p-4"
                            >
                                <Text
                                    as="p"
                                    weight="semibold"
                                    tone="strong"
                                    className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
                                >
                                    {turn.prompt}
                                </Text>
                                {turn.attachments &&
                                    turn.attachments.length > 0 && (
                                        <ul
                                            aria-label="Attached"
                                            className={`${SMALL_TILES} grid-cols-[repeat(auto-fill,minmax(7rem,1fr))]`}
                                        >
                                            {turn.attachments.map(({ url }) => (
                                                <li key={url}>
                                                    {renderMedia(url)}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                            </article>
                            <article
                                aria-label="Reply"
                                className="w-full max-w-[85%] min-w-0 self-start"
                            >
                                <Reply
                                    turn={turn}
                                    renderMedia={renderMedia}
                                    onRetry={
                                        turn === last ? onRetry : undefined
                                    }
                                />
                            </article>
                        </Fragment>
                    ))}
                </section>
            )}
            <ChatPromptInput
                aria-label="Message"
                className="flex flex-col gap-3 border-0"
            >
                <ChatPromptTextarea
                    aria-label={`Message ${agentTitle}`}
                    placeholder={`Message ${agentTitle}…`}
                    rows={3}
                    value={draft}
                    onChange={(event) => onDraftChange(event.target.value)}
                    onKeyDown={(event) => {
                        if (
                            event.key === "Enter" &&
                            !event.shiftKey &&
                            !event.nativeEvent.isComposing
                        ) {
                            event.preventDefault();
                            onSubmit();
                        }
                    }}
                    className="min-h-24"
                />
                {attachments && <ChatPromptInputFooter start={attachments} />}
            </ChatPromptInput>
        </>
    );
}
