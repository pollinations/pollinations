type DurationMetadata = {
    minDuration?: number;
    maxDuration?: number;
    allowedDurations: readonly number[];
};

export function audioDurationSettings(input: string, model?: DurationMetadata) {
    // The speech API accepts this range unless the model advertises tighter limits.
    const min = model?.minDuration ?? 0.5;
    const max = model?.maxDuration ?? 380;
    const choices = model?.allowedDurations ?? [];
    const value = input.trim() ? Number(input) : undefined;
    const valid =
        value === undefined ||
        (choices.length
            ? choices.includes(value)
            : Number.isFinite(value) && value >= min && value <= max);
    return {
        value: valid ? value : undefined,
        min,
        max,
        error: valid
            ? null
            : choices.length
              ? `Choose one of these durations: ${choices.join(", ")} seconds.`
              : `Choose a duration from ${min} to ${max} seconds.`,
    };
}
