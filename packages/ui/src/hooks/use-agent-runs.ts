import {
    useAuthState,
    usePollinationsChatTransport,
} from "@pollinations/sdk/react";
import { useEffect, useRef, useState } from "react";
import {
    type AgentItem,
    type AgentToolCall,
    type AgentTurn,
    replyText,
    userParts,
} from "./agent-turn.ts";

/** The conversation so far as chat messages; the last turn is the one to answer. */
function chatMessages(turns: AgentTurn[], linkImages: boolean) {
    return turns.flatMap((turn, index) => {
        const user = { role: "user", parts: userParts(turn, linkImages) };
        if (index === turns.length - 1) return [user];
        return [
            user,
            {
                role: "assistant",
                parts: [{ type: "text", text: replyText(turn) }],
                metadata: { output: turn.output },
            },
        ];
    });
}

type Threads = Record<string, AgentTurn[]>;

/** Names the account that owns the saved conversations without storing its key. */
function ownerTag(apiKey: string) {
    let hash = 5381;
    for (let index = 0; index < apiKey.length; index++)
        hash = ((hash * 33) ^ apiKey.charCodeAt(index)) >>> 0;
    return hash.toString(36);
}

function tabStorage() {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
}

// Guest drafts survive Connect. A signed-in draft belongs to that account.
function loadDrafts(
    draftKey: string,
    apiKey: string | null | undefined,
): Record<string, string> | undefined {
    try {
        const saved = JSON.parse(tabStorage()?.getItem(draftKey) ?? "null");
        // Before auth hydrates, leave an account's drafts untouched.
        if (saved?.owner && !apiKey) return;
        if (saved?.owner && apiKey && saved.owner !== ownerTag(apiKey))
            return {};
        return saved?.drafts;
    } catch {
        return undefined;
    }
}

/** This account's saved conversations. A reply that was still arriving when
 * the page went away comes back as interrupted, with Retry. */
function loadThreads(
    threadsKey: string,
    apiKey: string | null | undefined,
): Threads {
    try {
        const saved = JSON.parse(
            (apiKey && tabStorage()?.getItem(threadsKey)) || "null",
        );
        if (!apiKey || saved?.owner !== ownerTag(apiKey)) return {};
        return Object.fromEntries(
            Object.entries(saved.threads as Threads).map(([agent, turns]) => [
                agent,
                turns.map((turn) =>
                    turn.status === "running"
                        ? {
                              ...turn,
                              status: "interrupted" as const,
                              error: "The page was reloaded before the reply finished.",
                          }
                        : turn,
                ),
            ]),
        );
    } catch {
        return {};
    }
}

function saveThreads(threadsKey: string, apiKey: string, threads: Threads) {
    try {
        tabStorage()?.setItem(
            threadsKey,
            JSON.stringify({
                owner: ownerTag(apiKey),
                // A File cannot be saved; its uploaded link can. A turn whose
                // files never uploaded is left out: a retry would drop them.
                threads: Object.fromEntries(
                    Object.entries(threads).map(([agent, turns]) => [
                        agent,
                        turns
                            .filter(
                                (turn) =>
                                    turn.attachments || !turn.files?.length,
                            )
                            .map(({ files: _files, ...turn }) => turn),
                    ]),
                ),
            }),
        );
    } catch {
        // Storage is full or blocked: the conversation stays in memory.
    }
}

export type UseAgentRunsOptions = {
    /** Turns an attached file into the link the agent receives. */
    upload: (file: File) => Promise<string>;
    /** The agent also gets each image's link, for its tools. */
    linkImages?: boolean;
    /** Prefix for the saved conversations, unique per chat surface. */
    storageKey?: string;
};

/**
 * One conversation per agent, answered by a /v1/responses stream and kept for
 * the browser tab: tab storage goes when the tab closes, and disconnecting
 * clears it sooner.
 */
export function useAgentRuns(
    agent: string | undefined,
    {
        upload,
        linkImages = false,
        storageKey = "polli-agent",
    }: UseAgentRunsOptions,
) {
    const threadsKey = `${storageKey}-threads`;
    const draftKey = `${storageKey}-drafts`;
    const transport = usePollinationsChatTransport({ model: agent });
    const requests = useRef<Record<string, AbortController>>({});
    // Conversations belong to the signed-in account: they go when it changes.
    const { apiKey } = useAuthState();
    const [threads, setThreads] = useState(() =>
        loadThreads(threadsKey, apiKey),
    );
    const [drafts, setDrafts] = useState(() => loadDrafts(draftKey, apiKey));
    const [owner, setOwner] = useState(apiKey);
    if (owner !== apiKey) {
        setOwner(apiKey);
        setThreads(loadThreads(threadsKey, apiKey));
        if (owner) setDrafts({});
        else if (!drafts) setDrafts(loadDrafts(draftKey, apiKey));
    }
    useEffect(() => {
        if (!drafts) return;
        try {
            if (Object.keys(drafts).length)
                tabStorage()?.setItem(
                    draftKey,
                    JSON.stringify({
                        owner: apiKey && ownerTag(apiKey),
                        drafts,
                    }),
                );
            else tabStorage()?.removeItem(draftKey);
        } catch {
            // Keep the draft in memory when tab storage is unavailable.
        }
    }, [apiKey, drafts, draftKey]);
    function setDraft(value: string) {
        if (!agent) return;
        setDrafts((previous) => {
            const next = { ...previous };
            if (value) next[agent] = value;
            else delete next[agent];
            return next;
        });
    }
    const signedIn = useRef(apiKey);
    useEffect(() => {
        if (apiKey) saveThreads(threadsKey, apiKey, threads);
        // Disconnecting clears them; a page that has not read its key yet does not.
        else if (signedIn.current)
            try {
                tabStorage()?.removeItem(threadsKey);
            } catch {
                // Storage is blocked: there is nothing saved to clear.
            }
        signedIn.current = apiKey;
    }, [apiKey, threads, threadsKey]);
    useEffect(
        () => () => {
            for (const request of Object.values(requests.current))
                request.abort();
            requests.current = {};
        },
        [apiKey],
    );

    const turns = (agent && threads[agent]) || [];
    const busy = turns[turns.length - 1]?.status === "running";

    async function start(agent: string, turns: AgentTurn[]) {
        const request = new AbortController();
        requests.current[agent] = request;
        const turn = turns[turns.length - 1];
        const items: AgentItem[] = [];
        // A run that was cleared or replaced must not write to the thread.
        const show = (patch: Partial<AgentTurn> = {}) => {
            if (requests.current[agent] !== request) return;
            setThreads((previous) => {
                const list = previous[agent] ?? [];
                const last = list[list.length - 1];
                if (!last) return previous;
                const next = {
                    ...last,
                    items: items.map((item) => ({ ...item })),
                    ...patch,
                    ...(patch.status &&
                        patch.status !== "running" && { endedAt: Date.now() }),
                };
                return { ...previous, [agent]: [...list.slice(0, -1), next] };
            });
        };
        const tool = (callId: string, name = "") => {
            let call = items.find(
                (item): item is AgentToolCall =>
                    item.type === "tool" && item.callId === callId,
            );
            if (!call) {
                call = { type: "tool", callId, name, arguments: undefined };
                items.push(call);
            }
            return call;
        };
        show({
            status: "running",
            error: undefined,
            output: undefined,
            startedAt: Date.now(),
            endedAt: undefined,
        });
        try {
            const attachments =
                turn.attachments ??
                (await Promise.race([
                    Promise.all(
                        (turn.files ?? []).map(async (file) => ({
                            url: await upload(file),
                            mediaType: file.type,
                            filename: file.name,
                        })),
                    ),
                    // Stop does not wait for the uploads to finish.
                    new Promise<never>((_, reject) =>
                        request.signal.addEventListener(
                            "abort",
                            () => reject(request.signal.reason),
                            { once: true },
                        ),
                    ),
                ]));
            show({ attachments });
            const stream = await transport.sendMessages({
                messages: chatMessages(
                    [...turns.slice(0, -1), { ...turn, attachments }],
                    linkImages,
                ),
                abortSignal: request.signal,
                body: { model: agent },
            });
            const reader = stream.getReader();
            let text:
                | { id: string; item: AgentItem & { type: "text" } }
                | undefined;
            for (;;) {
                const { done, value: chunk } = await reader.read();
                if (done) break;
                if (chunk.type === "text-delta") {
                    if (text?.id !== chunk.id) {
                        text = {
                            id: chunk.id,
                            item: { type: "text", text: "" },
                        };
                        items.push(text.item);
                    }
                    text.item.text += chunk.delta;
                } else if (chunk.type === "tool-input-start") {
                    tool(chunk.toolCallId, chunk.toolName);
                } else if (chunk.type === "tool-input-available") {
                    tool(chunk.toolCallId, chunk.toolName).arguments =
                        chunk.input;
                } else if (chunk.type === "tool-output-available") {
                    tool(chunk.toolCallId).result = { output: chunk.output };
                } else if (chunk.type === "tool-output-error") {
                    tool(chunk.toolCallId).result = {
                        output: chunk.errorText,
                        isError: true,
                    };
                } else if (chunk.type === "error") {
                    return show({
                        status: "interrupted",
                        error: chunk.errorText,
                    });
                } else if (chunk.type === "finish") {
                    if (chunk.finishReason === "stop")
                        return show({
                            status: "done",
                            output: chunk.messageMetadata.output,
                        });
                    // A reply cut short keeps its text but is not replayed
                    // item by item: it may hold a call without its result.
                    return show({
                        status: "interrupted",
                        error:
                            chunk.finishReason === "length"
                                ? "The reply reached its limit before it was complete."
                                : "The reply was stopped by a content filter.",
                    });
                } else continue;
                show();
            }
            show({ status: "interrupted" });
        } catch (error) {
            show(
                request.signal.aborted
                    ? { status: "stopped" }
                    : {
                          status: "interrupted",
                          error:
                              error instanceof Error
                                  ? error.message
                                  : undefined,
                      },
            );
        }
    }

    return {
        turns,
        busy,
        draft: (agent && drafts?.[agent]) || "",
        setDraft,
        send(prompt: string, files: File[] = []) {
            if (!agent || busy) return;
            setDraft("");
            const next: AgentTurn[] = [
                ...turns,
                {
                    id: crypto.randomUUID(),
                    prompt,
                    files,
                    items: [],
                    status: "running",
                },
            ];
            setThreads((previous) => ({ ...previous, [agent]: next }));
            void start(agent, next);
        },
        retry() {
            if (agent && !busy && turns.length) void start(agent, turns);
        },
        /** Stops showing the reply; the agent may still finish its run. */
        stop() {
            if (agent) requests.current[agent]?.abort();
        },
        clear() {
            if (!agent) return;
            requests.current[agent]?.abort();
            delete requests.current[agent];
            setDraft("");
            setThreads(({ [agent]: _cleared, ...rest }) => rest);
        },
    };
}

export type UseAgentRunsResult = ReturnType<typeof useAgentRuns>;
