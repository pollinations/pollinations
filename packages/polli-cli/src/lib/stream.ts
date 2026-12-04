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
            }[];
            model?: string;
            usage?: { total_tokens?: number };
        };
        throwIfFailed(parsed);
        if (parsed.error) {
            throw new Error(
                parsed.error.message ?? JSON.stringify(parsed.error),
            );
        }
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
    let sawDone = false;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (data === "[DONE]") {
                    sawDone = true;
                    return;
                }
                let parsed: Record<string, unknown>;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    continue;
                }
                yield parsed;
            }
        }
        // Process any trailing data left in the buffer (stream that ended
        // right after its last line without a trailing newline or [DONE]).
        if (buffer.trim()) {
            const line = buffer.trim();
            if (line.startsWith("data:")) {
                const data = line.slice(5).trim();
                if (data === "[DONE]") {
                    sawDone = true;
                } else {
                    try {
                        yield JSON.parse(data) as Record<string, unknown>;
                    } catch {
                        // ignore
                    }
                }
            }
        }
        if (!sawDone) throw new Error("Stream interrupted before [DONE]");
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}
