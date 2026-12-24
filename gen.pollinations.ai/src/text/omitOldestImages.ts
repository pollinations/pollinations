type Part = Record<string, unknown>;

/** Rewrites image parts in items, their content and their tool results. */
function mapImages(
    value: unknown,
    imageType: string,
    replace: (image: Part) => Part,
): unknown {
    if (Array.isArray(value))
        return value.map((item) => mapImages(item, imageType, replace));
    if (!value || typeof value !== "object") return value;
    const part = value as Part;
    if (part.type === imageType) return replace(part);
    const mapped = { ...part };
    for (const key of ["content", "output"]) {
        if (key in part) mapped[key] = mapImages(part[key], imageType, replace);
    }
    return mapped;
}

function countImages(items: unknown[], imageType: string): number {
    let count = 0;
    mapImages(items, imageType, (image) => {
        count++;
        return image;
    });
    return count;
}

/**
 * Replaces the oldest images, including screenshots inside tool results, with
 * a short note once the conversation holds more than the model accepts.
 * Coding agents resend every image they have read, so otherwise every later
 * request fails, their own compaction included.
 *
 * Items from `newestFrom` on are never touched: when they alone exceed the
 * limit, the items come back unchanged for the caller to reject.
 */
export function omitOldestImages<T>(
    items: T[],
    maxImages: number,
    types: { image: string; text: string },
    newestFrom = items.length,
): T[] {
    const excess = countImages(items, types.image) - maxImages;
    if (
        excess <= 0 ||
        excess > countImages(items.slice(0, newestFrom), types.image)
    )
        return items;
    let seen = 0;
    return mapImages(items, types.image, (image) => {
        if (seen++ >= excess) return image;
        const { cache_control, prompt_cache_breakpoint } = image;
        return {
            type: types.text,
            text: `[image omitted: over the ${maxImages}-image limit]`,
            ...(cache_control != null && { cache_control }),
            ...(prompt_cache_breakpoint != null && { prompt_cache_breakpoint }),
        };
    }) as T[];
}
