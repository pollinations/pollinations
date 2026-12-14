export type RunErrorStage = "reference" | "visual" | "audio" | "decision";

// A dropped connection rejects fetch with a TypeError: "Failed to fetch" in
// Chrome, "Load failed" in Safari, "NetworkError…" in Firefox. Gen's own
// 4xx/5xx answers arrive as PollinationsError and are never resent.
export const connectionDropped = (error: unknown) =>
    error instanceof TypeError &&
    /failed to fetch|load failed|network ?error/i.test(error.message);

export function errorMessage(error: unknown, stage: RunErrorStage): string {
    if (connectionDropped(error)) {
        if (stage === "visual")
            return "The connection dropped. Generate again without changing the model, prompt, or settings to reuse the same seed.";
        if (stage === "reference")
            return "The connection dropped while uploading your reference files. Check your connection and try again.";
        return "The connection dropped before Play received a result. Check your connection before trying again.";
    }
    if (error instanceof Error) return error.message;
    return "Something went wrong. Please try again.";
}
