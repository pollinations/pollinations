/**
 * Gen answers some failed completions with HTTP 200: a top-level `error`, or
 * a choice that finished with `finish_reason: "error"`.
 */
export function throwIfFailed(completion: {
    error?: { message?: string };
    choices?: {
        finish_reason?: string | null;
        error?: { message?: string };
    }[];
}): void {
    const failed = completion.choices?.find(
        (choice) => choice.finish_reason === "error",
    );
    const error = completion.error ?? failed?.error;
    if (!error && !failed) return;
    throw new Error(
        error?.message ?? (error ? JSON.stringify(error) : "Completion failed"),
    );
}

/**
 * Reads a buffered chat completion and returns its assistant text. Rejects a
 * malformed envelope instead of treating it as an empty answer.
 */
export async function readCompletion(response: Response): Promise<{
    content: string;
    model?: string;
    tokens?: number;
    finishReason?: string | null;
}> {
    const data = (await response.json()) as {
        choices?: {
            message?: { content?: string | null; refusal?: string | null };
            finish_reason?: string | null;
        }[];
        model?: string;
        usage?: { total_tokens?: number };
    } | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Malformed completion response");
    }
    throwIfFailed(data);
    const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    const message = choice?.message;
    if (!message || typeof message !== "object") {
        throw new Error(
            "Malformed completion response: missing choices[0].message",
        );
    }
    return {
        content: message.content || message.refusal || "",
        model: data.model,
        tokens: data.usage?.total_tokens,
        finishReason: choice.finish_reason,
    };
}

/**
 * Zero-dependency SSE stream parser for OpenAI-compatible chat completions.
 * Yields content (or refusal) delta strings as they arrive.
 */
export async function* streamSSE(
    response: Response,
    onEvent?: (event: {
        model?: string;
        usage?: { total_tokens?: number };
        choices?: { finish_reason?: string | null }[];
    }) => void,
): AsyncGenerator<string, void> {
    for await (const event of sseEvents(response)) {
        const parsed = event as {
            error?: { message?: string };
            choices?: {
                delta?: { content?: string; refusal?: string };
                finish_reason?: string | null;
                error?: { message?: string };
            }[];
            model?: string;
            usage?: { total_tokens?: number };
        };
        throwIfFailed(parsed);
        onEvent?.(parsed);
        const delta = parsed.choices?.[0]?.delta;
        if (delta?.content) yield delta.content;
        if (delta?.refusal) yield delta.refusal;
    }
}

/** Yields each SSE data payload as parsed JSON until [DONE]. */
export async function* sseEvents(
    response: Response,
): AsyncGenerator<Record<string, unknown>, void> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    let skipLF = false;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                // The last line may end at EOF without a line ending.
                if (buffer.startsWith("data:")) {
                    dataLines.push(buffer.slice(5).replace(/^ /, ""));
                    buffer = "";
                }
                // Accept a terminal [DONE] marker at EOF, but never dispatch
                // unfinished JSON.
                if (
                    buffer === "" &&
                    dataLines.length === 1 &&
                    dataLines[0].trim() === "[DONE]"
                ) {
                    return;
                }
                throw new Error("Stream interrupted before [DONE]");
            }

            let text = decoder.decode(value, { stream: true });
            if (!text) continue;
            // A CRLF pair can straddle two network chunks.
            if (skipLF && text.startsWith("\n")) text = text.slice(1);
            skipLF = text.endsWith("\r");
            buffer += text;
            const lines = buffer.split(/\r\n|\r|\n/);
            buffer = lines.pop() ?? "";

            for (const line of lines) {
                if (line !== "") {
                    if (line === "data") dataLines.push("");
                    else if (line.startsWith("data:"))
                        dataLines.push(line.slice(5).replace(/^ /, ""));
                    continue;
                }

                // SSE dispatches on a blank line, joining data fields with LF.
                const data = dataLines.join("\n");
                dataLines = [];
                if (!data.trim()) continue;
                if (data.trim() === "[DONE]") return;
                let parsed: unknown;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    throw new Error("Invalid JSON in SSE event");
                }
                if (
                    parsed === null ||
                    typeof parsed !== "object" ||
                    Array.isArray(parsed)
                ) {
                    throw new Error("Invalid SSE event payload");
                }
                yield parsed as Record<string, unknown>;
            }
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}
