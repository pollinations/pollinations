import { CHAT_USAGE_MISSING_AT_DONE_MESSAGE } from "./chat/usage.ts";

// The usage validator swallows the provider's [DONE] when it fails there; its
// error event is the only record that the sentinel arrived.
function isUsageMissingAtDone(event: unknown): boolean {
    const error = (
        event as { error?: { code?: unknown; message?: unknown } } | null
    )?.error;
    return (
        error?.code === "usage_missing" &&
        error.message === CHAT_USAGE_MISSING_AT_DONE_MESSAGE
    );
}

export function summarizeStreamForLog(output: unknown) {
    const { streamEvents, doneSeen } = (output ?? {}) as {
        streamEvents?: unknown;
        doneSeen?: boolean;
    };
    if (!Array.isArray(streamEvents)) return undefined;
    return {
        chunks: streamEvents.length,
        doneSeen: doneSeen === true || streamEvents.some(isUsageMissingAtDone),
    };
}
